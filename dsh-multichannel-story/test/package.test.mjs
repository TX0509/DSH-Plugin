/**
 * check-package.cjs 自身的负例测试：检验它真的会失败，而不是"永远通过"。
 * 在临时目录里复制一份包，改动副本后运行检查；真实包不被修改。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function copyPackage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // node_modules（随包运行时安装的 playwright 等）很大且不参与包检查，复制时跳过。
  cpSync(PLUGIN_DIR, dir, { recursive: true, filter: (source) => basename(source) !== 'node_modules' })
  return dir
}

function runCheck(dir) {
  const result = spawnSync(process.execPath, [join(dir, 'scripts', 'check-package.cjs'), dir], {
    encoding: 'utf8',
    windowsHide: true,
  })
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

test('原样副本通过检查', (t) => {
  const { code, output } = runCheck(copyPackage(t))
  assert.equal(code, 0, output)
  assert.match(output, /all checks passed/u)
})

test('副本里混进本地产物（字节码 / .DS_Store）不影响清单校验', (t) => {
  const dir = copyPackage(t)
  const scripts = join(dir, 'assets', 'multichannel-story', 'scripts')
  writeFileSync(join(scripts, '.DS_Store'), 'x', 'utf8')
  mkdirSync(join(scripts, '__pycache__'), { recursive: true })
  writeFileSync(join(scripts, '__pycache__', 'tts.cpython-313.pyc'), 'x', 'utf8')

  // 写清单与校验清单必须对「本地产物」用同一口径：以前一边忽略、一边算差异，
  // 结果本机多一个 .DS_Store 就让 check-package 与 node --test 全红。
  const { code, output } = runCheck(dir)
  assert.equal(code, 0, output)
  assert.match(output, /all checks passed/u)
})

test('手改技能副本会被 MANIFEST 哈希抓住', (t) => {
  const dir = copyPackage(t)
  const target = join(dir, 'assets', 'multichannel-story', 'scripts', 'mcs.mjs')
  writeFileSync(target, `${readFileSync(target, 'utf8')}\n// tampered\n`, 'utf8')
  const { code, output } = runCheck(dir)
  assert.equal(code, 1, output)
  assert.match(output, /changed scripts\/mcs\.mjs/u)
})

test('缺 INSTALL.md、个人绝对路径、图标问题都会被判失败', (t) => {
  const dir = copyPackage(t)
  rmSync(join(dir, 'INSTALL.md'))
  const readme = join(dir, 'README.md')
  writeFileSync(readme, `${readFileSync(readme, 'utf8')}\n个人路径示例：C:\\Users\\someone\\repo\n`, 'utf8')
  writeFileSync(join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><text>图标</text></svg>', 'utf8')
  const { code, output } = runCheck(dir)
  assert.equal(code, 1, output)
  assert.match(output, /FAIL files\[\] entries exist — INSTALL\.md/u)
  assert.match(output, /FAIL no personal absolute paths in docs\/code/u)
  assert.match(output, /FAIL icon has no <text>/u)
})

test('跨平台约定缺失会被判失败（.gitattributes / 支持平台声明）', (t) => {
  const dir = copyPackage(t)
  rmSync(join(dir, '.gitattributes'))
  const readme = join(dir, 'README.md')
  writeFileSync(readme, readFileSync(readme, 'utf8').replace('## 支持平台', '## 平台说明'), 'utf8')
  const { code, output } = runCheck(dir)
  assert.equal(code, 1, output)
  assert.match(output, /\.gitattributes pins text files to LF/u)
  assert.match(output, /README has a supported-platform section/u)
})

test('README 图片：扩展名不符或越出包目录都会失败', (t) => {
  const dir = copyPackage(t)
  // PNG 内容改成 .jpg 扩展名
  renameSync(join(dir, 'docs', 'workbench.png'), join(dir, 'docs', 'workbench.jpg'))
  const readme = join(dir, 'README.md')
  writeFileSync(readme, readFileSync(readme, 'utf8').replace('docs/workbench.png', 'docs/workbench.jpg'), 'utf8')
  const mismatch = runCheck(dir)
  assert.equal(mismatch.code, 1, mismatch.output)
  assert.match(mismatch.output, /FAIL README images match their extension/u)

  // 越界路径不能被当成「包内图片」
  const dir2 = copyPackage(t)
  const readme2 = join(dir2, 'README.md')
  writeFileSync(readme2, readFileSync(readme2, 'utf8').replace('docs/workbench.png', 'docs/../../outside.png'), 'utf8')
  const escape = runCheck(dir2)
  assert.equal(escape.code, 1, escape.output)
  assert.match(escape.output, /FAIL README images exist/u)
})

test('package.json 的 files 覆盖自检依赖的文件', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  const files = manifest.files ?? []
  // .gitattributes 决定 LF 检入，check-package 会硬性要求它；它不在 files 里时
  // npm 不会打包隐藏文件，装到别处跑 check 就会失败（曾经真的漏过）。
  assert.ok(files.includes('.gitattributes'), 'files 必须包含 .gitattributes')
  for (const dir of ['scripts', 'assets', 'docs', 'test']) {
    assert.ok(files.includes(dir), `files 必须包含 ${dir}`)
  }
})

/** 找一条能用的 npm：优先 npm_execpath（npm test 时由 npm 注入），否则试 PATH 里的 npm。 */
function npmCommand() {
  const cli = process.env.npm_execpath
  if (cli !== undefined && /\.c?js$/u.test(cli)) return [process.execPath, cli]
  const probe = spawnSync('npm', ['--version'], { encoding: 'utf8', windowsHide: true })
  return probe.status === 0 ? ['npm', null] : null
}

test('npm pack 产物包含自检要求的文件（防 files 漏项）', (t) => {
  const command = npmCommand()
  if (command === null) {
    t.skip('找不到可用的 npm，跳过打包检查')
    return
  }
  const [bin, cli] = command
  const args = [...(cli === null ? [] : [cli]), 'pack', '--dry-run', '--json']
  const result = spawnSync(bin, args, { cwd: PLUGIN_DIR, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, `${result.stdout ?? ''}${result.stderr ?? ''}`)
  const packed = JSON.parse(result.stdout)[0].files.map((file) => file.path)
  for (const required of [
    '.gitattributes',
    'client.js',
    'index.js',
    'works.js',
    'cordis.patch.yml',
    'docs/workbench.png',
    'scripts/asset-hash.cjs',
    'scripts/js-source-scan.cjs',
    'scripts/platform-audit.cjs',
    'scripts/sync-themes.mjs',
    'scripts/theme-block.cjs',
    'assets/multichannel-story/SKILL.md',
    'vendor/guizang-design/package.json',
    'vendor/guizang-design/skills/guizang-page-skill/scripts/render.mjs',
    'vendor/guizang-design/skills/guizang-page-skill/assets/themes.json',
    'vendor/guizang-design/skills/guizang-social-card-skill/scripts/render.mjs',
    'vendor/guizang-design/skills/guizang-social-card-skill/validate-social-deck.mjs',
  ]) {
    assert.ok(packed.includes(required), `打包产物缺少 ${required}：检查 package.json 的 files`)
  }
  assert.ok(!packed.some((file) => file.includes('node_modules/')), 'node_modules 不应被打进 npm 包')
})

test('缺 SKILL.md 时给一条 FAIL 而不是抛栈', (t) => {
  const dir = copyPackage(t)
  rmSync(join(dir, 'assets', 'multichannel-story', 'SKILL.md'))
  const { code, output } = runCheck(dir)
  assert.equal(code, 1, output)
  assert.match(output, /FAIL bundled SKILL\.md exists/u)
  assert.ok(!/at Object\.<anonymous>/u.test(output), output)
})

// ---------------------------------------------------------------- 运行时依赖与数据文件
// 以前只扫 index.js 的单引号 `from './x.js'`：其他根模块、双引号、副作用 import、
// export from、动态 import()、require() 与数据文件漏打包都拦不住。

test('根级运行时模块的相对 import 漏进 files[] 会被判失败', (t) => {
  const cases = [
    { file: 'pool.js', line: "import './runtime-helper-1.js'\n", helper: 'runtime-helper-1.js' },
    { file: 'tones.js', line: 'export { helper } from "./runtime-helper-2.js"\n', helper: 'runtime-helper-2.js' },
    { file: 'hot.js', line: "const helper = await import('./runtime-helper-3.js')\n", helper: 'runtime-helper-3.js' },
    { file: 'works.js', line: "const helper = require('./runtime-helper-4.js')\n", helper: 'runtime-helper-4.js' },
  ]
  for (const item of cases) {
    const dir = copyPackage(t)
    writeFileSync(join(dir, item.helper), 'export const helper = 1\n', 'utf8')
    const target = join(dir, item.file)
    writeFileSync(target, `${item.line}${readFileSync(target, 'utf8')}`, 'utf8')
    const { code, output } = runCheck(dir)
    assert.equal(code, 1, `${item.file}：${output}`)
    assert.match(output, new RegExp(`FAIL files\\[\\] covers runtime module imports — ${item.helper.replace(/\./gu, '\\.')}(?:,|$)`, 'mu'))
  }
})

test('根级运行时模块的相对 import 指向缺失文件或越出包目录会被判失败', (t) => {
  for (const specifier of ['./no-such-module.js', '../outside-module.js']) {
    const dir = copyPackage(t)
    const target = join(dir, 'tones.js')
    writeFileSync(target, `import { missing } from '${specifier}'\n${readFileSync(target, 'utf8')}`, 'utf8')
    const { code, output } = runCheck(dir)
    assert.equal(code, 1, output)
    assert.match(output, /FAIL runtime relative imports resolve inside package — tones\.js -> /u)
    assert.ok(output.includes(specifier), output)
  }
})

test('注释、普通字符串、无插值模板与正则里的 import/require 文本不误报', (t) => {
  const dir = copyPackage(t)
  const target = join(dir, 'hot.js')
  const noise = [
    "// import './ghost-a.js'",
    "/* require('./ghost-b.js') */",
    "const noteA = \"import('./ghost-c.js')\"",
    "const noteB = `require('./ghost-d.js')`",
    "const noteC = `import('./ghost-e.js')`",
    "const noteD = 'import(dynamicPath)'",
    '// require(dynamicPath) 只在注释里',
    'const noteRegex = /import\\(["\']\\.\\/ghost-f\\.js/u',
    '',
  ].join('\n')
  writeFileSync(target, `${noise}${readFileSync(target, 'utf8')}`, 'utf8')
  const { code, output } = runCheck(dir)
  assert.equal(code, 0, output)
  assert.match(output, /all checks passed/u)
  assert.doesNotMatch(output, /FAIL runtime dynamic imports are statically analyzable/u)
  assert.doesNotMatch(output, /ghost-/u)
})

test('无插值模板、字面量拼接、括号与多行静态 import 能被静态解析并检查 files[] 覆盖', (t) => {
  const dir = copyPackage(t)
  const helpers = ['dyn-a.js', 'dyn-b.js', 'dyn-c.js', 'dyn-d.js', 'dyn-e.js', 'dyn-f.js', 'dyn-g.js']
  for (const helper of helpers) writeFileSync(join(dir, helper), 'export const helper = 1\n', 'utf8')
  const target = join(dir, 'hot.js')
  const additions = [
    'import {',
    '  helper as importedHelper,',
    "} from './dyn-e.js'",
    'const a = await import(`./dyn-a.js`)',
    "const b = require('./dyn-' + 'b.js')",
    'const c = await import("./dyn-" + `c.js`)',
    "const d = require(('./dyn-d.js'))",
    'const f = await import(`./dyn-${""}f.js`)',
    "const g = await import('./dyn-' + ('g' + '.js'))",
    '',
  ].join('\n')
  writeFileSync(target, `${additions}${readFileSync(target, 'utf8')}`, 'utf8')
  const { code, output } = runCheck(dir)
  assert.equal(code, 1, output)
  for (const helper of ['dyn-a.js', 'dyn-b.js', 'dyn-c.js', 'dyn-d.js', 'dyn-e.js', 'dyn-g.js']) {
    assert.match(output, new RegExp(`FAIL files\\[\\] covers runtime module imports — .*${helper.replace(/\./gu, '\\.')}(?:,|$)`, 'mu'))
  }
  // 带插值的模板不在静态求值范围内：它不是「已覆盖的依赖」，而是 fail-closed。
  assert.match(output, /FAIL runtime dynamic imports are statically analyzable — hot\.js -> import\(`\.\/dyn-\$\{""\}f\.js`\)/u)
  assert.doesNotMatch(output, /FAIL runtime relative imports resolve inside package/u)
})

test('无法静态求值的动态 import/require 明确报 FAIL（fail-closed）', (t) => {
  const cases = [
    { file: 'hot.js', line: "const m1 = await import('./' + name + '.js')\n", callee: 'import' },
    { file: 'hot.js', line: 'const m2 = await import(`./${name}.js`)\n', callee: 'import' },
    { file: 'works.js', line: 'const m3 = require(somePath)\n', callee: 'require' },
    { file: 'tones.js', line: "const m4 = require(compute('./x.js'))\n", callee: 'require' },
    { file: 'pool.js', line: 'const m5 = require()\n', callee: 'require' },
  ]
  for (const item of cases) {
    const dir = copyPackage(t)
    const target = join(dir, item.file)
    writeFileSync(target, `${item.line}${readFileSync(target, 'utf8')}`, 'utf8')
    const { code, output } = runCheck(dir)
    assert.equal(code, 1, output)
    assert.match(output, /FAIL runtime dynamic imports are statically analyzable — /u)
    assert.match(output, new RegExp(`${item.file.replace(/\./gu, '\\.')} -> ${item.callee}\\(`, 'u'))
  }
})

test('运行时数据文件缺失或漏出 files[] 会被判失败', (t) => {
  // tones.builtin.json 磁盘上缺失
  const missing = copyPackage(t)
  rmSync(join(missing, 'tones.builtin.json'))
  const missingResult = runCheck(missing)
  assert.equal(missingResult.code, 1, missingResult.output)
  assert.match(missingResult.output, /FAIL runtime data files exist — tones\.builtin\.json/u)

  // tones.builtin.json 在磁盘上但 files[] 没列它
  const unpacked = copyPackage(t)
  const manifestPath = join(unpacked, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.files = manifest.files.filter((entry) => entry !== 'tones.builtin.json')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  const unpackedResult = runCheck(unpacked)
  assert.equal(unpackedResult.code, 1, unpackedResult.output)
  assert.match(unpackedResult.output, /FAIL files\[\] covers runtime data files — tones\.builtin\.json/u)

  // files[] 没有包含 assets 目录：技能脚本与 SKILL.md 都算未覆盖，原有 assets 检查仍保留
  const noAssets = copyPackage(t)
  const manifestPath2 = join(noAssets, 'package.json')
  const manifest2 = JSON.parse(readFileSync(manifestPath2, 'utf8'))
  manifest2.files = manifest2.files.filter((entry) => entry !== 'assets')
  writeFileSync(manifestPath2, JSON.stringify(manifest2, null, 2) + '\n', 'utf8')
  const noAssetsResult = runCheck(noAssets)
  assert.equal(noAssetsResult.code, 1, noAssetsResult.output)
  assert.match(noAssetsResult.output, /FAIL files\[\] lists assets/u)
  assert.match(noAssetsResult.output, /FAIL files\[\] covers runtime data files — .*assets\/multichannel-story\/scripts\/mcs\.mjs/u)
  assert.match(noAssetsResult.output, /FAIL files\[\] covers runtime data files — .*assets\/multichannel-story\/scripts\/tts\.py/u)

  // 技能脚本缺失：runtime data 检查与 assets MANIFEST 都会报出来
  const noScript = copyPackage(t)
  rmSync(join(noScript, 'assets', 'multichannel-story', 'scripts', 'scaffold-video.py'))
  const noScriptResult = runCheck(noScript)
  assert.equal(noScriptResult.code, 1, noScriptResult.output)
  assert.match(noScriptResult.output, /FAIL runtime data files exist — assets\/multichannel-story\/scripts\/scaffold-video\.py/u)
  assert.match(noScriptResult.output, /FAIL assets match MANIFEST/u)
})

test('files[] glob 按路径段匹配：* 不跨 /，支持 ** 与 ?', (t) => {
  // 负例：locale/nested/extra.json 不应被 locale/*.json 误认覆盖
  const nested = copyPackage(t)
  mkdirSync(join(nested, 'locale', 'nested'), { recursive: true })
  writeFileSync(join(nested, 'locale', 'nested', 'extra.json'), '{}\n', 'utf8')
  const hotNested = join(nested, 'hot.js')
  writeFileSync(hotNested, `import extra from './locale/nested/extra.json' with { type: 'json' }\n${readFileSync(hotNested, 'utf8')}`, 'utf8')
  const nestedResult = runCheck(nested)
  assert.equal(nestedResult.code, 1, nestedResult.output)
  assert.match(nestedResult.output, /FAIL files\[\] covers runtime module imports — locale\/nested\/extra\.json/u)

  // 正例：同目录层级的 locale/extra.json 被 locale/*.json 覆盖
  const single = copyPackage(t)
  writeFileSync(join(single, 'locale', 'extra.json'), '{}\n', 'utf8')
  const hotSingle = join(single, 'hot.js')
  writeFileSync(hotSingle, `import extra from './locale/extra.json' with { type: 'json' }\n${readFileSync(hotSingle, 'utf8')}`, 'utf8')
  const singleResult = runCheck(single)
  assert.equal(singleResult.code, 0, singleResult.output)
  assert.match(singleResult.output, /all checks passed/u)

  // ? 只匹配单个非 / 字符：根级新模块 helper.js 可由 h?lper.js 覆盖
  const question = copyPackage(t)
  writeFileSync(join(question, 'helper.js'), 'export const helper = 1\n', 'utf8')
  const manifestPath = join(question, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.files.push('h?lper.js')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  const questionResult = runCheck(question)
  assert.equal(questionResult.code, 0, questionResult.output)
  assert.match(questionResult.output, /ok   files\[\] covers root runtime modules/u)

  // ** 跨目录：hot.js 引用的 sub/helper.js 可由 **/helper.js 覆盖
  const globstar = copyPackage(t)
  mkdirSync(join(globstar, 'sub'), { recursive: true })
  writeFileSync(join(globstar, 'sub', 'helper.js'), 'export const helper = 1\n', 'utf8')
  const hotGlobstar = join(globstar, 'hot.js')
  writeFileSync(hotGlobstar, "import { helper } from './sub/helper.js'\n" + readFileSync(hotGlobstar, 'utf8'), 'utf8')
  const manifestPath2 = join(globstar, 'package.json')
  const manifest2 = JSON.parse(readFileSync(manifestPath2, 'utf8'))
  manifest2.files.push('**/helper.js')
  writeFileSync(manifestPath2, JSON.stringify(manifest2, null, 2) + '\n', 'utf8')
  const globstarResult = runCheck(globstar)
  assert.equal(globstarResult.code, 0, globstarResult.output)
  assert.match(globstarResult.output, /all checks passed/u)
})

test('engines.dsh 用范围覆盖 0.3.x、0.4.x，保留 0.2.2-rc.5', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  assert.equal(manifest.engines?.dsh, '0.2.2-rc.5 || ^0.3.0-rc.2 || ^0.4.0-alpha.1')
})

test('engines.node 与随包 guizang 运行时一致（防 Node 版本声明漂移）', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  const runtime = JSON.parse(readFileSync(join(PLUGIN_DIR, 'vendor', 'guizang-design', 'package.json'), 'utf8'))
  assert.equal(runtime.engines?.node, '^22.19.0 || >=24.0.0')
  assert.equal(manifest.engines?.node, runtime.engines.node)
})

// ---------------------------------------------------------------- files[] 与 patch 解析
// 这两项曾经是「假绿」：files[] 只查固定文件名，漏掉 icon.svg / locale/*.json 照样通过；
// cordis.patch.yml 则完全没被读过，挂错 name、id 非法、重复挂载都拦不住。

test('files[] 漏掉 icon.svg 或 locale/*.json 会被判失败', (t) => {
  const dir = copyPackage(t)
  const manifestPath = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.files = manifest.files.filter((entry) => entry !== 'icon.svg' && !entry.startsWith('locale/'))
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  const { code, output } = runCheck(dir)
  assert.equal(code, 1, output)
  assert.match(output, /FAIL files\[\] lists icon\.svg/u)
  assert.match(output, /FAIL files\[\] lists locale\/\*\.json/u)
})

test('cordis.patch.yml：重复挂载 / name 不符 / id 非法 / 多条 insert 都会被判失败', (t) => {
  const patchWith = (body) => `# 顶部说明（含注释不应影响解析）\n${body}\n`
  const cases = [
    {
      label: '重复挂载',
      body: '- insert:\n    - id: multichannel-story\n      name: \'dsh-multichannel-story\'\n'
        + '- insert:\n    - id: multichannel-story-2\n      name: \'dsh-multichannel-story\'',
      expects: [/FAIL patch declares exactly one top-level insert/u, /FAIL patch does not mount the plugin twice/u],
    },
    {
      label: 'name 与包名不符',
      body: '- insert:\n    - id: multichannel-story\n      name: \'dsh-other-plugin\'',
      expects: [/FAIL patch insert name matches package\.json name/u],
    },
    {
      label: 'id 非法',
      body: '- insert:\n    - id: Multichannel_Story\n      name: \'dsh-multichannel-story\'',
      expects: [/FAIL patch insert id is a valid loader id/u],
    },
    {
      label: 'id 缺失',
      body: '- insert:\n    - name: \'dsh-multichannel-story\'',
      expects: [/FAIL patch insert id is a valid loader id/u],
    },
    {
      label: 'insert 下列了两个条目',
      body: '- insert:\n    - id: multichannel-story\n      name: \'dsh-multichannel-story\'\n'
        + '    - id: multichannel-story-2\n      name: \'dsh-multichannel-story\'',
      expects: [/FAIL patch insert lists a single entry/u],
    },
  ]
  for (const item of cases) {
    const dir = copyPackage(t)
    writeFileSync(join(dir, 'cordis.patch.yml'), patchWith(item.body), 'utf8')
    const { code, output } = runCheck(dir)
    assert.equal(code, 1, `${item.label}：${output}`)
    for (const pattern of item.expects) assert.match(output, pattern, item.label)
  }
})

test('cordis.patch.yml：注释、行尾注释与单引号写法不影响解析', (t) => {
  const dir = copyPackage(t)
  writeFileSync(join(dir, 'cordis.patch.yml'), [
    '# 注释里出现 - insert: 只是示例，不算挂载',
    '#   - insert:',
    '',
    '- insert:',
    '    # 这条挂载 multichannel-story 的 Host 行',
    '    - id: multichannel-story   # loader 内唯一即可，可以和包名不同',
    '      name: \'dsh-multichannel-story\'   # 单引号写法',
    '',
  ].join('\n'), 'utf8')

  const { code, output } = runCheck(dir)
  assert.equal(code, 0, output)
  assert.match(output, /ok   patch insert name matches package\.json name/u)
  assert.match(output, /ok   patch insert id is a valid loader id/u)
})

test('check-themes 门禁强制要求上游，且 npm test 不依赖它', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  // 没装 dsh-guizang-design 时 sync-themes.mjs --check 会打印「跳过」并以 0 退出，
  // 不带 --require-source 的 check-themes 就是一道永远绿的门禁。
  assert.match(manifest.scripts['check-themes'], /--check\b/u)
  assert.match(manifest.scripts['check-themes'], /--require-source\b/u)
  // 反过来，npm test 也不能依赖 check-themes：那会让没装上游的机器假红。
  assert.ok(!/check-themes/u.test(manifest.scripts.test), 'npm test 不应调用 check-themes')
})
