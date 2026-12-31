/**
 * Small, dependency-free JSON and content-block helpers shared by the quality
 * gate and aggregation code.
 */

/** @param {unknown} value */
export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Join the text blocks of a tool/subagent result.
 *
 * @param {unknown} content - Usually `SubagentResult.output`, an array of blocks.
 * @returns {string}
 */
export function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Extract the last complete JSON object from a final answer.
 *
 * Models sometimes wrap their JSON in prose or a fenced block. Scanning balanced
 * braces (while respecting JSON strings and escapes) lets us find the report
 * without depending on leading/trailing whitespace or fence style. The last
 * parseable object wins; nested candidates are accepted too when an outer
 * object is not valid JSON.
 *
 * @param {unknown} raw - Model-facing final text.
 * @returns {Record<string, unknown>}
 */
export function extractJsonObject(raw) {
  if (typeof raw !== 'string') throw new Error('最终答复不是文本，无法提取 JSON 对象')
  const text = raw.trim()
  if (text.length === 0) throw new Error('最终答复为空')

  const candidates = []
  let index = 0
  while (index < text.length) {
    if (text[index] !== '{') {
      index += 1
      continue
    }

    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let cursor = index; cursor < text.length; cursor += 1) {
      const char = text[cursor]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        inString = true
        continue
      }
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          end = cursor
          break
        }
      }
    }

    if (end === -1) {
      index += 1
      continue
    }

    try {
      const parsed = JSON.parse(text.slice(index, end + 1))
      if (isObject(parsed)) {
        candidates.push(parsed)
        index = end + 1
        continue
      }
    } catch {
      // An earlier brace may have been prose; advance one character and keep
      // looking so a valid object nested later in the text is not skipped.
    }
    index += 1
  }

  if (candidates.length === 0) {
    throw new Error('未找到可解析的 JSON 对象（需要完整的对象，不是数组或纯文本）')
  }
  return candidates[candidates.length - 1]
}
