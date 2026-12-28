/**
 * 正则字面量提取器：将任意正则表达式静态分析为数学上必现的 >=3 Unicode 码点字面量析取范式（OR of ANDs），
 * 用于驱动 SQLite FTS5 trigram 倒排索引做毫秒级粗筛，随后由真实 RegExp 做精确验证。
 *
 * 完备性原则（零漏召回）：
 * - 任一顶层分支无法证明存在 >=3 Unicode 码点的必现字面量时，整体返回 ftsQuery = null，安全回退热表全扫；
 * - 严格区分精确量词（{1} / {n}）与可变量词（? / * / + / {m,n}），防止跨可重复原子错误拼接（如 /ab+c/ 绝不要求 "abc"）；
 * - 按 Unicode 码点长度（而非 UTF-16 code unit 长度）判断 >=3，避免 Emoji/代理对被 FTS5 trigram 漏掉；
 * - 遇到 NUL 字符（\0）或带 /u + /i 的非 ASCII 罕见折叠场景时保守断开/回退。
 */

const MAX_REGEX_LENGTH = 300

function codePointLength(str) {
  return [...String(str)].length
}

function escapeFtsPhrase(str) {
  return `"${String(str).replace(/"/g, '""')}"`
}

/**
 * 按顶层 `|` 拆分正则（忽略括号内、字符类 `[...]` 内和转义的 `\|`）。
 */
function splitTopLevelAlternation(pattern) {
  const branches = []
  let depth = 0
  let inClass = false
  let start = 0

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      continue
    }
    if (ch === '[') {
      inClass = true
    } else if (ch === '(') {
      depth++
    } else if (ch === ')') {
      if (depth > 0) depth--
    } else if (ch === '|' && depth === 0) {
      branches.push(pattern.slice(start, i))
      start = i + 1
    }
  }
  branches.push(pattern.slice(start))
  return branches
}

/**
 * 读取紧跟在某个原子之后的量词，返回精确上下界 { min, max, endIndex }。
 */
function readQuantifier(pattern, idx) {
  if (idx >= pattern.length) {
    return { min: 1, max: 1, endIndex: idx }
  }
  const ch = pattern[idx]
  if (ch === '?') {
    let end = idx + 1
    if (pattern[end] === '?') end++
    return { min: 0, max: 1, endIndex: end }
  }
  if (ch === '*') {
    let end = idx + 1
    if (pattern[end] === '?') end++
    return { min: 0, max: Infinity, endIndex: end }
  }
  if (ch === '+') {
    let end = idx + 1
    if (pattern[end] === '?') end++
    return { min: 1, max: Infinity, endIndex: end }
  }
  if (ch === '{') {
    const m = pattern.slice(idx).match(/^\{(\d+)(?:,(\d*))?\}\??/)
    if (m) {
      const min = Number(m[1])
      const max = m[2] === undefined ? min : m[2] === '' ? Infinity : Number(m[2])
      return { min, max, endIndex: idx + m[0].length }
    }
  }
  return { min: 1, max: 1, endIndex: idx }
}

function isRegexMetaLiteralEscape(ch) {
  return /^[dDwWsSbBpPk0-9c]$/.test(ch)
}

function decodeEscapeChar(pattern, idx) {
  const ch = pattern[idx]
  if (ch === undefined) return { literal: null, next: idx }
  if (ch === 'n') return { literal: '\n', next: idx + 1 }
  if (ch === 'r') return { literal: '\r', next: idx + 1 }
  if (ch === 't') return { literal: '\t', next: idx + 1 }
  if (ch === 'x' && /^[0-9a-fA-F]{2}/.test(pattern.slice(idx + 1, idx + 3))) {
    const code = parseInt(pattern.slice(idx + 1, idx + 3), 16)
    return { literal: code === 0 ? null : String.fromCharCode(code), next: idx + 3 }
  }
  if (ch === 'u') {
    if (pattern[idx + 1] === '{') {
      const m = pattern.slice(idx + 2).match(/^([0-9a-fA-F]+)\}/)
      if (m) {
        const cp = parseInt(m[1], 16)
        return { literal: cp === 0 ? null : String.fromCodePoint(cp), next: idx + 2 + m[0].length }
      }
    } else if (/^[0-9a-fA-F]{4}/.test(pattern.slice(idx + 1, idx + 5))) {
      const code = parseInt(pattern.slice(idx + 1, idx + 5), 16)
      return { literal: code === 0 ? null : String.fromCharCode(code), next: idx + 5 }
    }
  }
  if (isRegexMetaLiteralEscape(ch)) {
    return { literal: null, next: idx + 1 }
  }
  return { literal: ch, next: idx + 1 }
}

/**
 * 读取一个完整 Unicode 码点字符（正确处理代理对 Emoji，避免量词挂到半个代理对上）。
 */
function readSingleChar(pattern, idx) {
  const cp = pattern.codePointAt(idx)
  if (cp === undefined) return { char: '', next: idx }
  const char = String.fromCodePoint(cp)
  return { char, next: idx + char.length }
}

/**
 * 从单个无顶层 `|` 的分支中提取数学上必现的连续字面量片段数组（按 Unicode 码点长度 >= 3）。
 */
function extractRequiredLiteralsFromBranch(branch) {
  const literals = []
  let current = ''
  const flush = () => {
    if (codePointLength(current) >= 3) {
      literals.push(current)
    }
    current = ''
  }

  function applySingleLiteral(char, q) {
    if (!char || char === '\0' || q.min === 0) {
      flush()
      return
    }
    const repeatCap = Math.min(q.min, 16)
    const repeated = char.repeat(repeatCap)
    if (q.min === q.max && q.min <= 16) {
      // 精确重复次数（如 {1} 或 {3}）：不破坏前后相邻性
      current += repeated
    } else {
      // 可变上界（如 + 或 {1,5} 或 {2,}）：
      // prefix + repeated 必现，但不能跨可重复原子把 prefix 和 suffix 拼成一整段！
      // 例如 /ab+c/ 匹配 "abbc" 时："ab" 必现、"bc" 必现，但 "abc" 不必现。
      current += repeated
      flush()
      current = repeated
    }
  }

  let i = 0
  while (i < branch.length) {
    const ch = branch[i]

    if (ch === '^' || ch === '$') {
      flush()
      i++
      continue
    }

    if (ch === '.') {
      flush()
      const q = readQuantifier(branch, i + 1)
      i = q.endIndex
      continue
    }

    if (ch === '[') {
      flush()
      i++
      while (i < branch.length) {
        if (branch[i] === '\\') {
          i += 2
          continue
        }
        if (branch[i] === ']') {
          i++
          break
        }
        i++
      }
      const q = readQuantifier(branch, i)
      i = q.endIndex
      continue
    }

    if (ch === '(') {
      let depth = 1
      let inClass = false
      let j = i + 1
      while (j < branch.length && depth > 0) {
        if (branch[j] === '\\') {
          j += 2
          continue
        }
        if (inClass) {
          if (branch[j] === ']') inClass = false
        } else if (branch[j] === '[') {
          inClass = true
        } else if (branch[j] === '(') {
          depth++
        } else if (branch[j] === ')') {
          depth--
        }
        j++
      }
      const inner = branch.slice(i + 1, j - 1)
      const q = readQuantifier(branch, j)
      const isLookaround =
        inner.startsWith('?=') || inner.startsWith('?!') || inner.startsWith('?<=') || inner.startsWith('?<!')

      if (q.min >= 1 && !isLookaround) {
        let stripped = inner
        if (stripped.startsWith('?:')) stripped = stripped.slice(2)
        else if (/^\?<[^>]+>/.test(stripped)) stripped = stripped.replace(/^\?<[^>]+>/, '')
        const subBranches = splitTopLevelAlternation(stripped)
        if (subBranches.length === 1) {
          const isPlainPureLiteral = !/[\\.*+?^${}()|[\]\0]/.test(stripped)
          if (isPlainPureLiteral && q.min === 1 && q.max === 1) {
            // 纯字面量单次分组（如 (RAPID)）：可安全与前后相连
            current += stripped
          } else if (isPlainPureLiteral && q.min === q.max && q.min <= 8) {
            current += stripped.repeat(q.min)
          } else {
            // 含内部量词或可重复分组（如 x(abc)+y）：严禁跨分组拼接前后缀，只提取组内必现字面量
            flush()
            for (const sl of extractRequiredLiteralsFromBranch(subBranches[0])) {
              literals.push(sl)
            }
          }
        } else {
          flush()
        }
      } else {
        flush()
      }
      i = q.endIndex
      continue
    }

    if (ch === '\\') {
      const decoded = decodeEscapeChar(branch, i + 1)
      const q = readQuantifier(branch, decoded.next)
      applySingleLiteral(decoded.literal, q)
      i = q.endIndex
      continue
    }

    const { char, next } = readSingleChar(branch, i)
    const q = readQuantifier(branch, next)
    applySingleLiteral(char, q)
    i = q.endIndex
  }
  flush()

  // 去重并按码点长度降序保留最具区分度的前 6 个必现字面量
  return [...new Set(literals)].sort((a, b) => codePointLength(b) - codePointLength(a)).slice(0, 6)
}

/**
 * 编译并校验用户正则，同时生成可选的 FTS5 trigram 粗筛查询表达式。
 * @returns {{ regexp: RegExp, ftsQuery: string | null }}
 */
export function compileSearchRegex(pattern, flags = 'i') {
  const src = String(pattern || '')
  if (!src) {
    throw new Error('regex pattern is empty')
  }
  if (src.length > MAX_REGEX_LENGTH) {
    throw new Error(`regex pattern exceeds ${MAX_REGEX_LENGTH} characters`)
  }
  const safeFlags = String(flags ?? 'i')
    .replace(/[^imsu]/g, '')
    .split('')
    .filter((ch, idx, arr) => arr.indexOf(ch) === idx)
    .join('')

  let regexp
  try {
    regexp = new RegExp(src, safeFlags)
  } catch (err) {
    throw new Error(`Invalid regex: ${err?.message || err}`)
  }

  // 同时开启 /i 与 /u 时，ECMAScript Unicode 折叠含极罕见特殊映射（如 s<->ſ, k<->K），保守回退热扫确保 100% 等价
  if (safeFlags.includes('i') && safeFlags.includes('u')) {
    return { regexp, ftsQuery: null }
  }

  const branches = splitTopLevelAlternation(src)
  if (branches.length === 0 || branches.length > 16) {
    return { regexp, ftsQuery: null }
  }

  const branchClauses = []
  for (const branch of branches) {
    const lits = extractRequiredLiteralsFromBranch(branch)
    // 任意一个分支缺少 >=3 码点的必现字面量，则无法安全用 FTS5 粗筛（回退全扫保证 100% 召回）
    if (lits.length === 0) {
      return { regexp, ftsQuery: null }
    }
    branchClauses.push(`(${lits.map(escapeFtsPhrase).join(' AND ')})`)
  }

  return {
    regexp,
    ftsQuery: branchClauses.join(' OR '),
  }
}

export function buildFtsSubstringQuery(keyword) {
  const trimmed = String(keyword || '').trim()
  if (codePointLength(trimmed) < 3 || trimmed.includes('\0')) {
    return null
  }
  return escapeFtsPhrase(trimmed)
}
