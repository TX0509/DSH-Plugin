/**
 * 技能文档契约：X / 微博原帖截图必须硬触发 ego-browser。
 *
 * 这些断言防的是「以后顺手改文案，把硬触发又改回一句可有可无的偏好」：
 * 素材口径要显式同意、选了抓取要补跑 --images、抓不到要停下来、
 * 截图只作证据（账号 / 原帖 URL / 截取时间），以及 setup.md 里的修复路径。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SKILL_DIR = join(PLUGIN_DIR, 'assets', 'multichannel-story')
const read = (relative) => readFileSync(join(SKILL_DIR, relative), 'utf8')

test('SKILL.md：X / 微博原帖截图是硬触发，先自检再加载 ego-browser', () => {
  const skill = read('SKILL.md')
  assert.match(skill, /### 社媒原帖截图：硬触发（X \/ 微博）/u, '硬触发要有自己的小节')
  assert.match(skill, /mcs preflight --images/u, '先补素材链路自检')
  assert.match(skill, /加载 `ego-browser` 技能/u, '要明确让 agent 去加载 ego-browser 技能')
  assert.match(skill, /技能目录还没刷新/u, '旧会话加载不到时要给兜底，而不是判成“没装”')
  assert.match(skill, /先直接跑 `ego-browser skill` 拿当前版本的指南/u, '兜底先走 CLI 指南，不要依赖可能不展开的 ~ 路径')
  assert.match(skill, /新开一个会话/u, '技能目录过期时要让用户新开会话')
  assert.match(skill, /抓不到就停/u, '抓不到必须停下，不许硬做')
  assert.match(skill, /不要用搜索摘要拼假截图/u, '抓不到时不许伪造截图')
  assert.match(skill, /assets\/x\//u, '原帖截图要落到 assets/x/')
  assert.match(skill, /原帖 URL/u, '要留原帖 URL 作为来源')
  assert.match(skill, /只是正文引用了推文链接、不需要截图时，用 `web_search` 核实事实即可/u, '只是引用链接时不要抓图，避免为一条链接卡在素材依赖上')
})

test('SKILL.md：素材口径必须显式同意，选了抓取要补跑 --images', () => {
  const skill = read('SKILL.md')
  assert.match(skill, /没得到明确同意不要抓任何社媒原帖/u)
  assert.match(skill, /补跑一次带 `--images` 的自检/u, '入口自检默认不查素材链路，选完口径要补跑')
  assert.match(skill, /用户拒绝抓取时，只走「用户提供截图」或「中文译文卡」/u)
})

test('SKILL.md：不要做的事写清同意、伪造与截图用途', () => {
  const skill = read('SKILL.md')
  assert.match(skill, /不要在没得到用户同意时抓取 X \/ 微博原帖/u)
  assert.match(skill, /截图只作证据/u)
  assert.match(skill, /必须写账号、原帖 URL 与截取时间/u)
})

test('references 与 README 跟着硬触发一起走', () => {
  const copy = read('references/copy-and-images.md')
  assert.match(copy, /硬触发 ego-browser/u)
  assert.match(copy, /assets\/x\//u)

  const setup = read('references/setup.md')
  assert.match(setup, /装了 ego lite 却报缺/u, '升级后 junction 悬空是真实故障，要写修复路径')
  assert.match(setup, /onboarding/u)
  assert.match(setup, /重启 DSH/u)
  assert.match(setup, /新开一个会话/u, '重启后旧会话可能仍持旧技能目录，要新开会话')
  assert.match(setup, /unknown or no longer available/u, '要说明这个报错不代表没装')
  assert.match(setup, /不要手删 `~\/\.agents\/skills\/ego-browser` 了事/u, '不能靠手删/拷一份冒充安装')

  const page = read('references/page.md')
  assert.match(page, /原帖 URL/u)

  const checklist = read('references/checklist.md')
  assert.match(checklist, /X \/ 微博原帖截图（如有）/u, '交付检查表要核对原帖截图与来源标注')

  const readme = readFileSync(join(PLUGIN_DIR, 'README.md'), 'utf8')
  assert.match(readme, /ego-browser`（X \/ 微博原帖截图硬触发/u, '依赖表要写明硬触发')
})
