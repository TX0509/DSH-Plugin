/**
 * 零依赖的 JavaScript 词法扫描器，供 check-package 与 platform-audit 共用。
 *
 * 目标不是做完整语法分析，而是把「代码」与「注释、字符串、模板静态文本、正则」分开：
 *   - check-package 从代码 token 中找 import / export / 动态 import() / require()；
 *   - platform-audit 只检查去掉注释与字符串后的代码骨架（模板插值里的代码保留）。
 *
 * 支持单/双引号字符串、转义、模板字符串（含嵌套 ${} 与嵌套模板）、行/块注释、
 * 正则字面量与常见的正则/除法歧义场景。无法可靠扫描的源码会抛 JsScanError，
 * 调用方应当把它当成失败（fail-closed），而不是吞掉后当作没有依赖。
 */
'use strict'

class JsScanError extends Error {
  constructor(message, position, source) {
    const before = source.slice(0, position)
    const line = before.split(/\r\n|\r|\n/u).length
    const lastBreak = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r'))
    const column = position - lastBreak
    super(`${message} (line ${line}, column ${column})`)
    this.name = 'JsScanError'
    this.position = position
    this.line = line
    this.column = column
  }
}

const KEYWORDS_BEFORE_REGEX = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await',
])

const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch'])

const MULTI_PUNCTUATORS = [
  '>>>=', '===', '!==', '>>>', '**=', '&&=', '||=', '??=', '<<=', '>>=', '...',
  '=>', '?.', '??', '++', '--', '&&', '||', '==', '!=', '<=', '>=', '+=', '-=',
  '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
].sort((left, right) => right.length - left.length)

const SINGLE_PUNCTUATORS = new Set('{}()[];,.:?~!@#%^&*+-=<>|/'.split(''))
const IDENTIFIER_RE = /[\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*/uy
const NUMBER_RE = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?)n?/uy

function isSpaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'
    || ch === '\u00a0' || ch === '\ufeff' || ch === '\u2028' || ch === '\u2029'
}

function readEscape(source, slash) {
  const next = source[slash + 1]
  if (next === undefined) throw new JsScanError('unterminated escape sequence', slash, source)
  switch (next) {
    case 'n': return { text: '\n', next: slash + 2 }
    case 'r': return { text: '\r', next: slash + 2 }
    case 't': return { text: '\t', next: slash + 2 }
    case 'b': return { text: '\b', next: slash + 2 }
    case 'f': return { text: '\f', next: slash + 2 }
    case 'v': return { text: '\v', next: slash + 2 }
    case '0': return { text: '\0', next: slash + 2 }
    case '\n': return { text: '', next: slash + 2 }
    case '\r':
      return { text: '', next: source[slash + 2] === '\n' ? slash + 3 : slash + 2 }
    case 'x': {
      const hex = source.slice(slash + 2, slash + 4)
      if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
        return { text: String.fromCharCode(Number.parseInt(hex, 16)), next: slash + 4 }
      }
      return { text: 'x', next: slash + 2 }
    }
    case 'u': {
      if (source[slash + 2] === '{') {
        const close = source.indexOf('}', slash + 3)
        const hex = close === -1 ? '' : source.slice(slash + 3, close)
        if (/^[0-9a-fA-F]{1,6}$/u.test(hex)) {
          const codePoint = Number.parseInt(hex, 16)
          if (codePoint <= 0x10ffff) return { text: String.fromCodePoint(codePoint), next: close + 1 }
        }
        return { text: 'u', next: slash + 2 }
      }
      const hex = source.slice(slash + 2, slash + 6)
      if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
        return { text: String.fromCharCode(Number.parseInt(hex, 16)), next: slash + 6 }
      }
      return { text: 'u', next: slash + 2 }
    }
    default:
      return { text: next, next: slash + 2 }
  }
}

function readString(source, start, quote) {
  let index = start + 1
  let value = ''
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\\') {
      const escape = readEscape(source, index)
      value += escape.text
      index = escape.next
      continue
    }
    if (ch === quote) {
      index += 1
      return { type: 'string', value, raw: source.slice(start, index), start, end: index }
    }
    if (ch === '\n' || ch === '\r') throw new JsScanError('unterminated string literal', start, source)
    value += ch
    index += 1
  }
  throw new JsScanError('unterminated string literal', start, source)
}

function readRegex(source, start) {
  let index = start + 1
  let inClass = false
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\\') {
      index += 2
      continue
    }
    if (ch === '\n' || ch === '\r') throw new JsScanError('unterminated regular expression', start, source)
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      index += 1
      while (index < source.length && /[a-z]/iu.test(source[index])) index += 1
      return { type: 'regex', value: source.slice(start, index), raw: source.slice(start, index), start, end: index }
    }
    index += 1
  }
  throw new JsScanError('unterminated regular expression', start, source)
}

function regexAllowedAfter(previous) {
  if (previous === null) return true
  if (previous.type === 'identifier') return KEYWORDS_BEFORE_REGEX.has(previous.value)
  if (previous.type !== 'punct') return false
  if (previous.controlClose === true) return true
  return previous.value !== ')' && previous.value !== ']' && previous.value !== '}'
    && previous.value !== '++' && previous.value !== '--'
}

function readPunct(source, start) {
  for (const punctuator of MULTI_PUNCTUATORS) {
    if (source.startsWith(punctuator, start)) {
      // `?.` 后紧跟数字其实是三元 `?` + `.5`，不是可选链。
      if (punctuator === '?.' && /[0-9]/u.test(source[start + 2] ?? '')) continue
      return { type: 'punct', value: punctuator, raw: punctuator, start, end: start + punctuator.length }
    }
  }
  const ch = source[start]
  if (!SINGLE_PUNCTUATORS.has(ch)) return null
  return { type: 'punct', value: ch, raw: ch, start, end: start + 1 }
}

function readTemplate(source, start) {
  let index = start + 1
  let value = ''
  let hasExpression = false
  const expressions = []
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\\') {
      const escape = readEscape(source, index)
      value += escape.text
      index = escape.next
      continue
    }
    if (ch === '`') {
      index += 1
      return {
        type: 'template',
        value: hasExpression ? null : value,
        raw: source.slice(start, index),
        start,
        end: index,
        expressions,
      }
    }
    if (ch === '$' && source[index + 1] === '{') {
      hasExpression = true
      const sub = scanSequence(source, index + 2, true)
      expressions.push(sub.tokens)
      index = sub.end + 1
      continue
    }
    if (ch === '\r') {
      if (source[index + 1] === '\n') index += 1
      value += '\n'
      index += 1
      continue
    }
    value += ch
    index += 1
  }
  throw new JsScanError('unterminated template literal', start, source)
}

function scanSequence(source, start, stopAtTemplateBrace) {
  const tokens = []
  const parenStack = []
  let index = start
  let braceDepth = 0
  let previous = null
  while (index < source.length) {
    const ch = source[index]
    if (isSpaceChar(ch)) {
      index += 1
      continue
    }
    if (ch === '#' && (index === 0 || (index === 1 && source.charCodeAt(0) === 0xfeff)) && source[index + 1] === '!') {
      index += 2
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1
      continue
    }
    if (ch === '/' && source[index + 1] === '/') {
      index += 2
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1
      continue
    }
    if (ch === '/' && source[index + 1] === '*') {
      const close = source.indexOf('*/', index + 2)
      if (close === -1) throw new JsScanError('unterminated block comment', index, source)
      index = close + 2
      continue
    }
    if (stopAtTemplateBrace && ch === '}' && braceDepth === 0) return { tokens, end: index }

    if (ch === "'" || ch === '"') {
      const token = readString(source, index, ch)
      tokens.push(token)
      previous = token
      index = token.end
      continue
    }
    if (ch === '`') {
      const token = readTemplate(source, index)
      tokens.push(token)
      previous = token
      index = token.end
      continue
    }
    if (ch === '/' && regexAllowedAfter(previous)) {
      const token = readRegex(source, index)
      tokens.push(token)
      previous = token
      index = token.end
      continue
    }
    if (/[0-9]/u.test(ch) || (ch === '.' && /[0-9]/u.test(source[index + 1] ?? ''))) {
      NUMBER_RE.lastIndex = index
      const match = NUMBER_RE.exec(source)
      if (match !== null) {
        const token = { type: 'number', value: match[0], raw: match[0], start: index, end: index + match[0].length }
        tokens.push(token)
        previous = token
        index = token.end
        continue
      }
    }
    IDENTIFIER_RE.lastIndex = index
    const identifier = IDENTIFIER_RE.exec(source)
    if (identifier !== null) {
      const token = { type: 'identifier', value: identifier[0], raw: identifier[0], start: index, end: index + identifier[0].length }
      tokens.push(token)
      previous = token
      index = token.end
      continue
    }
    const punct = readPunct(source, index)
    if (punct === null) throw new JsScanError(`unexpected character ${JSON.stringify(ch)}`, index, source)
    if (stopAtTemplateBrace) {
      if (punct.value === '{') braceDepth += 1
      else if (punct.value === '}') braceDepth -= 1
    }
    tokens.push(punct)
    previous = punct
    index = punct.end
    if (punct.value === '(') {
      const before = tokens[tokens.length - 2]
      parenStack.push(before !== undefined && before.type === 'identifier' && CONTROL_KEYWORDS.has(before.value))
    } else if (punct.value === ')') {
      const wasControl = parenStack.pop()
      if (wasControl === true) punct.controlClose = true
    }
  }
  if (stopAtTemplateBrace) throw new JsScanError('unterminated template expression', start, source)
  return { tokens, end: index }
}

/**
 * @param {string} source
 * @returns {object[]} tokens，注释与空白被丢弃
 */
function tokenize(source) {
  if (typeof source !== 'string') throw new TypeError('source must be a string')
  return scanSequence(source, 0, false).tokens
}

function appendCodePart(parts, text) {
  if (text === '') return
  const last = parts.length === 0 ? '' : parts[parts.length - 1]
  if (last !== '' && /[\w$]$/u.test(last) && /^[\w$]/u.test(text)) parts.push(' ')
  parts.push(text)
}

/**
 * 把 token 还原成只含代码的文本：注释去掉，字符串/无插值模板/正则换成占位符，
 * 模板 ${} 插值里的代码递归保留。用于 $HOME / shell 等源码规则匹配。
 * @param {object[]} tokens
 * @returns {string}
 */
function sanitizedCode(tokens) {
  const parts = []
  for (const token of tokens) {
    if (token.type === 'string' || token.type === 'regex') {
      appendCodePart(parts, "''")
    } else if (token.type === 'template') {
      if (token.expressions.length === 0) {
        appendCodePart(parts, '``')
      } else {
        appendCodePart(parts, '`')
        for (const expression of token.expressions) {
          appendCodePart(parts, '${')
          appendCodePart(parts, sanitizedCode(expression))
          appendCodePart(parts, '}')
        }
        appendCodePart(parts, '`')
      }
    } else {
      appendCodePart(parts, token.raw)
    }
  }
  return parts.join('')
}

function evaluateStaticString(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return { ok: false, reason: 'empty expression' }
  let position = 0
  const parseExpression = () => {
    let left = parseTerm()
    if (!left.ok) return left
    while (position < tokens.length && tokens[position].type === 'punct' && tokens[position].value === '+') {
      position += 1
      const right = parseTerm()
      if (!right.ok) return right
      left = { ok: true, value: left.value + right.value }
    }
    return left
  }
  const parseTerm = () => {
    const token = tokens[position]
    if (token === undefined) return { ok: false, reason: 'unexpected end of expression' }
    if (token.type === 'string') {
      position += 1
      return { ok: true, value: token.value }
    }
    if (token.type === 'template' && token.expressions.length === 0) {
      position += 1
      return { ok: true, value: token.value }
    }
    if (token.type === 'punct' && token.value === '(') {
      position += 1
      const inner = parseExpression()
      if (!inner.ok) return inner
      if (!(tokens[position]?.type === 'punct' && tokens[position].value === ')')) {
        return { ok: false, reason: 'missing closing parenthesis' }
      }
      position += 1
      return inner
    }
    return { ok: false, reason: `unsupported token ${token.raw}` }
  }
  const result = parseExpression()
  if (!result.ok) return result
  if (position !== tokens.length) return { ok: false, reason: 'unsupported expression' }
  return result
}

function findClosingParen(tokens, openIndex) {
  let depth = 0
  for (let index = openIndex; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.type !== 'punct') continue
    if (token.value === '(') depth += 1
    else if (token.value === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function handleDynamicCall(callee, openIndex, tokens, source, out) {
  const open = tokens[openIndex]
  const closeIndex = findClosingParen(tokens, openIndex)
  if (closeIndex === -1) {
    out.unresolvedDynamic.push({ callee, expression: '<unterminated call>', start: open.start })
    return
  }
  // `function require(name) {}` / 类方法 `require(name) {}` 是声明，不是加载调用。
  if (callee === 'require' && tokens[closeIndex + 1]?.type === 'punct' && tokens[closeIndex + 1].value === '{') return
  const argumentTokens = tokens.slice(openIndex + 1, closeIndex)
  const firstArgument = []
  let depth = 0
  for (const token of argumentTokens) {
    if (token.type === 'punct') {
      if (token.value === '(' || token.value === '[' || token.value === '{') depth += 1
      else if (token.value === ')' || token.value === ']' || token.value === '}') depth -= 1
      else if (token.value === ',' && depth === 0) break
    }
    firstArgument.push(token)
  }
  const start = firstArgument[0]?.start ?? tokens[closeIndex].start
  const end = firstArgument[firstArgument.length - 1]?.end ?? tokens[closeIndex].start
  const expression = source.slice(start, end).trim()
  const evaluated = evaluateStaticString(firstArgument)
  if (evaluated.ok) {
    out.references.push({
      specifier: evaluated.value,
      kind: callee === 'import' ? 'dynamic-import' : 'require',
      start: open.start,
    })
    return
  }
  out.unresolvedDynamic.push({ callee, expression: expression === '' ? '<empty>' : expression, start: open.start })
}

function collectModuleReferences(tokens, source, out) {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.type === 'template') {
      for (const expression of token.expressions) collectModuleReferences(expression, source, out)
      continue
    }
    if (token.type !== 'identifier') continue
    const previous = tokens[index - 1]
    if (previous !== undefined && previous.type === 'punct' && (previous.value === '.' || previous.value === '?.')) continue

    if (token.value === 'import') {
      const next = tokens[index + 1]
      if (next === undefined) continue
      if (next.type === 'punct' && next.value === '(') {
        handleDynamicCall('import', index + 1, tokens, source, out)
        continue
      }
      if (next.type === 'punct' && next.value === '.') continue
      if (next.type === 'string') {
        out.references.push({ specifier: next.value, kind: 'import', start: next.start })
        continue
      }
      const allowedStart = next.type === 'identifier'
        || (next.type === 'punct' && (next.value === '{' || next.value === '*'))
      if (!allowedStart) continue
      for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
        const current = tokens[cursor]
        if (current.type === 'template') break
        if (current.type === 'identifier' && current.value === 'from'
          && tokens[cursor + 1]?.type === 'string') {
          out.references.push({ specifier: tokens[cursor + 1].value, kind: 'import', start: tokens[cursor + 1].start })
          break
        }
        if (current.type === 'punct' && (current.value === ';' || current.value === '=')) break
        if (cursor > index + 1 && current.type === 'identifier'
          && (current.value === 'import' || current.value === 'export' || current.value === 'function'
            || current.value === 'const' || current.value === 'let' || current.value === 'var')) break
      }
      continue
    }

    if (token.value === 'export') {
      const next = tokens[index + 1]
      if (next === undefined || next.type !== 'punct') continue
      if (next.value === '*') {
        let cursor = index + 2
        if (tokens[cursor]?.type === 'identifier' && tokens[cursor].value === 'as') cursor += 2
        if (tokens[cursor]?.type === 'identifier' && tokens[cursor].value === 'from'
          && tokens[cursor + 1]?.type === 'string') {
          out.references.push({ specifier: tokens[cursor + 1].value, kind: 'export', start: tokens[cursor + 1].start })
        }
      } else if (next.value === '{') {
        let cursor = index + 2
        let depth = 1
        while (cursor < tokens.length && depth > 0) {
          const current = tokens[cursor]
          if (current.type === 'punct' && current.value === '{') depth += 1
          else if (current.type === 'punct' && current.value === '}') depth -= 1
          cursor += 1
        }
        if (depth === 0 && tokens[cursor]?.type === 'identifier' && tokens[cursor].value === 'from'
          && tokens[cursor + 1]?.type === 'string') {
          out.references.push({ specifier: tokens[cursor + 1].value, kind: 'export', start: tokens[cursor + 1].start })
        }
      }
      continue
    }

    if (token.value === 'require') {
      const next = tokens[index + 1]
      if (next !== undefined && next.type === 'punct' && next.value === '(') {
        handleDynamicCall('require', index + 1, tokens, source, out)
      }
    }
  }
}

/**
 * @param {string} source
 * @returns {{ tokens: object[], code: string, references: object[], unresolvedDynamic: object[] }}
 */
function scanJavaScript(source) {
  const tokens = tokenize(source)
  const out = { references: [], unresolvedDynamic: [] }
  collectModuleReferences(tokens, source, out)
  return {
    tokens,
    code: sanitizedCode(tokens),
    references: out.references,
    unresolvedDynamic: out.unresolvedDynamic,
  }
}

module.exports = {
  JsScanError,
  tokenize,
  sanitizedCode,
  scanJavaScript,
  evaluateStaticString,
  scanModuleReferences: (source) => {
    const scanned = scanJavaScript(source)
    return { references: scanned.references, unresolvedDynamic: scanned.unresolvedDynamic }
  },
}
