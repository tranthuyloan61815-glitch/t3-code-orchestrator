import { ok } from 'node:assert'
import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CARDS } from '../spec/cards.ts'

const root = resolve(import.meta.dirname, '..')
const localTool = (name, file) => join(root, 'node_modules', name, file)
const compiler = localTool('typescript', 'lib/typescript.js')
const runner = localTool('vitest', 'dist/node.js')

// M01–M17 的声明校验不依赖目录是否已经落地，供 M00 和单卡验收共用。
export function cardDirectory(card) {
  const [path] = card.paths
  ok(card.paths.length === 1 && typeof path === 'string' && /^orchestrator\/(packages|apps)\/[a-z][a-z0-9-]*\/$/.test(path),
    card.id + ' 必须绑定 packages 或 apps 下的唯一单层独占目录')
  return path
}

function cardRoot(card) {
  const path = cardDirectory(card)
  let dir = root
  for (const part of path.split('/').slice(1, -1)) {
    dir = join(dir, part)
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) {
      throw new Error('本卡目录尚未建立或不是实体目录：' + path)
    }
  }
  return dir
}

function sources(dir) {
  const files = []
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'coverage', '.tmp', '.git'].includes(item.name)) continue
    if (item.isSymbolicLink()) throw new Error('卡片中不允许链接到其他范围')
    const file = join(dir, item.name)
    if (item.isDirectory()) files.push(...sources(file))
    else if (item.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(item.name)) files.push(file)
  }
  return files
}

async function typecheck(files) {
  const { default: ts } = await import(pathToFileURL(compiler).href)
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile)
  if (config.error) throw new Error('无法读取 TypeScript 配置')
  const options = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root)
  const program = ts.createProgram(files, { ...options.options, noEmit: true, incremental: false })
  const issues = [...options.errors, ...ts.getPreEmitDiagnostics(program)]
  if (issues.length) {
    const first = issues[0]
    const line = first.file?.getLineAndCharacterOfPosition(first.start ?? 0).line
    throw new Error('静态检查发现 ' + issues.length + ' 项问题，首项 TS' + first.code +
      (line === undefined ? '' : '，位置 ' + first.file.fileName + ':' + (line + 1)))
  }
}

async function main(args) {
  const card = CARDS.find(({ id }) => id === args[0])
  if (args.length !== 1 || !card) {
    throw new Error('请精确指定一个卡号。在仓库根目录执行 node orchestrator/scripts/card.mjs M00，' +
      '或在 orchestrator 目录执行 node scripts/card.mjs M00')
  }
  if (card.id === 'M00') {
    await import('./verify-spec.mjs')
    if (existsSync(compiler)) await typecheck(sources(join(root, 'spec')))
    else console.log('离线模式：已验证契约，未安装 TypeScript，未执行完整静态类型检查。')
    return
  }

  const dir = cardRoot(card)
  const files = sources(dir)
  if (!files.some(file => /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/.test(file))) {
    throw new Error('本卡没有测试用例，不能通过验收')
  }
  if (!existsSync(compiler) || !existsSync(runner)) {
    throw new Error('本卡需要本地 TypeScript 和 Vitest，未自动安装依赖')
  }
  await typecheck(files.filter(file => /\.(?:[cm]?ts|tsx)$/.test(file)))
  // 禁止加载其他卡的配置；缓存、临时产物和用例发现均限定在本卡。
  const tmp = join(dir, '.tmp')
  if (!existsSync(tmp)) mkdirSync(tmp)
  if (!lstatSync(tmp).isDirectory()) throw new Error('本卡临时目录不能是链接')
  process.chdir(dir)
  const { startVitest } = await import(pathToFileURL(runner).href)
  const context = await startVitest('test', [], {
    root: dir, dir, config: false, watch: false, passWithNoTests: false,
    cache: false, coverage: { enabled: false },
    env: { TMP: tmp, TEMP: tmp, TMPDIR: tmp },
  }, { cacheDir: join(tmp, 'vite') })
  try {
    const tests = context.getTestModules().flatMap(module => [...module.children.allTests()])
    if (!tests.some(test => test.result().state === 'passed') ||
        tests.some(test => test.result().state === 'failed') || process.exitCode) {
      throw new Error('本卡测试未通过或没有执行用例')
    }
  } finally {
    await context.close()
  }
}

// 验证脚本会导入上面的目录规则，不能在模块初始化时等待它反向导入本模块。
if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    console.error('任务卡验收失败：' + error.message)
    process.exitCode = 1
  })
}
