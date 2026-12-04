import { EXEMPT_TOOL_MAX_COUNT, EXEMPT_TOOL_MAX_LENGTH, type SettingsIssue } from '../shared/contracts.js'

const RESERVED_EXEMPT_TOOL = 'run_code'

export type ParsedExemptTools =
  { readonly ok: true; readonly tools: string[] } | { readonly ok: false; readonly issue: SettingsIssue }

export function formatExemptTools(tools: readonly string[]): string {
  return tools.join(', ')
}

/** Parse comma- or whitespace-separated exact tool names entered in the UI. */
export function parseExemptToolsInput(raw: string): ParsedExemptTools {
  const tokens = raw.split(/[\s,，]+/).filter(Boolean)
  const tools: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    const n = i + 1
    if (/[\s\p{Cc}]/u.test(token)) {
      return { ok: false, issue: { code: 'exempt_tool_invalid', params: { n } } }
    }
    if (token === RESERVED_EXEMPT_TOOL) {
      return { ok: false, issue: { code: 'exempt_tool_reserved', params: { n } } }
    }
    if (token.length > EXEMPT_TOOL_MAX_LENGTH) {
      return { ok: false, issue: { code: 'exempt_tool_length', params: { n, max: EXEMPT_TOOL_MAX_LENGTH } } }
    }
    if (!seen.has(token)) {
      if (tools.length >= EXEMPT_TOOL_MAX_COUNT) {
        return { ok: false, issue: { code: 'exempt_tool_count', params: { n, max: EXEMPT_TOOL_MAX_COUNT } } }
      }
      seen.add(token)
      tools.push(token)
    }
  }
  return { ok: true, tools }
}
