/** Word counting and string formatting utilities for IM message limits and templates. */
const words = new Intl.Segmenter('zh', { granularity: 'word' })
export const IM_WORDS = 100
export const NOTE_WORDS = 30
/** Counts word-like segments across Chinese, English, and mixed text, ignoring punctuation. */
export function wordCount(text: string): number {
  let count = 0
  for (const segment of words.segment(text)) if (segment.isWordLike) count++
  return count
}
/** Validates that an outgoing IM Markdown message does not exceed `IM_WORDS` (link labels and URLs both count toward the limit). */
export function checkedImText(text: string): string {
  const count = wordCount(text)
  if (count > IM_WORDS) throw new Error(`IM message has ${count} words; maximum is ${IM_WORDS}. Rewrite as a short high-level update. Do not split it into multiple messages.`)
  return text
}
/** A question for a person followed by its default, which is cut where the message has a word limit. */
export function questionText(limited: boolean, text: string, fallback: string): string {
  if (text.toLowerCase().includes(fallback.toLowerCase())) return text
  const end = limited ? [...words.segment(fallback)].filter(segment => segment.isWordLike)[NOTE_WORDS]?.index : undefined
  const shown = end === undefined ? fallback : `${fallback.slice(0, end).trimEnd()}…`
  return `${text}\n\n${/\p{Script=Han}/u.test(text) ? '除非另有说明，我会先这样做：' : 'Unless told otherwise, I go on with this: '}${shown}`
}
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')
/** Case-insensitive comparison for GitHub logins and repository names. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
