/** Pure git diff formatting and pagination helpers. */

export function formatDiffForChat(value) {
  const lines = String(value ?? '').split('\n')
  const body = []
  let added = 0
  let removed = 0
  let hunks = 0
  for (const line of lines) {
    if (/^(diff --git |index |--- |\+\+\+ )/.test(line)) continue
    if (line.startsWith('@@')) {
      hunks += 1
      body.push('', `── 改动 ${hunks} ──`, line)
      continue
    }
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
    body.push(line)
  }
  return { text: body.join('\n').trimEnd(), added, removed, hunks }
}

export function splitDiffPages(text, limit) {
  const lines = String(text ?? '').split('\n')
  const pages = []
  let current = ''
  for (const line of lines) {
    if (line.length > limit) {
      if (current.length > 0) {
        pages.push(current)
        current = ''
      }
      for (let index = 0; index < line.length; index += limit) {
        pages.push(line.slice(index, index + limit))
      }
      continue
    }
    const next = current.length === 0 ? line : `${current}\n${line}`
    if (next.length > limit && current.length > 0) {
      pages.push(current)
      current = line
    } else {
      current = next
    }
  }
  if (current.length > 0) pages.push(current)
  return pages.length > 0 ? pages : ['']
}
