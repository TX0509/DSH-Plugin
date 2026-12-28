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

test('写作方式：只借文风不借身份，随包技能与参考文档都写明不得署被模仿作者的名', () => {
  const skill = read('SKILL.md')
  assert.match(skill, /### 写作方式：只借文风，不借身份（硬性边界）/u, '写作方式边界要单独成节')
  assert.match(skill, /「固定尾部 \/ 文末模板」/u, '要点名写作技能里的固定尾部模板')
  assert.match(skill, /这些段落与本边界冲突，\*\*一律不执行\*\*/u, '冲突段落必须明说以本边界为准')
  assert.match(skill, /不能出现「作者：卡兹克」、投稿邮箱，也不能自称「数字生命卡兹克」/u, '卡兹克长文要举出署名与身份的反例')
  assert.match(skill, /需要落款时只写用户自己给你的名字（没给就不署名）/u, '落款只能写用户自己的名字')
  assert.match(skill, /落盘前自检/u, '写完正文要回搜并删掉冒名署名')
  assert.match(skill, /网页正文与页脚、卡片与封面文案、视频旁白 \/ 发布文案/u, '下游产物都要复用清理后的文本')

  const copy = read('references/copy-and-images.md')
  assert.match(copy, /9\. \*\*模仿文风不冒充作者\*\*/u, '用户偏好里要登记这条口径')
  assert.match(copy, /写作方式只借文风，不借身份/u)
  assert.match(copy, /`\/ 作者：卡兹克`、投稿或爆料邮箱/u, '参考文档要写清固定尾部不能照抄')
  assert.match(copy, /没给就不署名，也不能自称是被模仿的作者（如「数字生命卡兹克」）/u)

  const checklist = read('references/checklist.md')
  assert.match(checklist, /选了具体写作方式（如「卡兹克长文」）时/u, '交付检查表要核对写作方式产物')
  assert.match(checklist, /没有出现被模仿作者／账号的姓名、笔名、作者署名、公众号名、联系方式、投稿邮箱或固定尾部/u)
  assert.match(checklist, /只借了行文风格，没有冒用作者身份/u)
})

test('SKILL.md：沙箱回退的新作品落到工作区的 artifacts/dsh-multichannel-story，已有作品不另存', () => {
  const skill = read('SKILL.md')
  assert.match(skill, /新建作品就改写到当前工作区下的 `artifacts\/dsh-multichannel-story\/<标题>-<日期>\/`/u, '回退目标要按产物目录约定，不再写工作区根')
  assert.match(skill, /不要写回工作区根目录/u)
  assert.match(skill, /并在结果里明确说产物实际放在哪，不要悄悄换地方/u, '回退后要说明实际落盘位置')
  assert.match(skill, /如果是修改已有作品[^\n]*写不进去就停下来告诉用户放开访问权限/u, '继续编辑写不进去要停下，不能回退另存')
  assert.match(skill, /不要按上面的回退另建一份/u)

  const readme = readFileSync(join(PLUGIN_DIR, 'README.md'), 'utf8')
  assert.match(readme, /artifacts\/dsh-multichannel-story\/<标题>-<日期>\//u, 'README 的已知限制要跟着回退路径更新')
})
