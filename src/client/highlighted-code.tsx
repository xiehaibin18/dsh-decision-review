/** @jsxRuntime classic */
import * as React from 'react'
import type { PendingActionSummary } from '../shared/contracts.js'

export interface HighlightSpan {
  readonly text: string
  readonly style?: React.CSSProperties
}

export type CodeHighlighter = (code: string) => readonly (readonly HighlightSpan[])[] | undefined

export interface CodeHighlightRuntime {
  readonly languageForPath: (filePath: string) => string | undefined
  readonly useCodeHighlighter: (language: string | undefined) => CodeHighlighter
}

const PLAIN_HIGHLIGHTER: CodeHighlighter = () => undefined

const FALLBACK_RUNTIME: CodeHighlightRuntime = {
  languageForPath: () => undefined,
  useCodeHighlighter: () => PLAIN_HIGHLIGHTER,
}

const CodeHighlightContext = React.createContext<CodeHighlightRuntime>(FALLBACK_RUNTIME)

export function CodeHighlightProvider({
  runtime,
  children,
}: {
  runtime: CodeHighlightRuntime | null | undefined
  children?: React.ReactNode
}) {
  return <CodeHighlightContext.Provider value={runtime ?? FALLBACK_RUNTIME}>{children}</CodeHighlightContext.Provider>
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim()
  return (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))
}

/** Pick the Shiki grammar id for a pending approval action's code snippet. */
export function languageForPendingAction(
  action: PendingActionSummary,
  code: string,
  languageForPath: (filePath: string) => string | undefined,
): string | undefined {
  if (action.kind === 'command') return 'bash'
  if (action.kind === 'file' && action.target) return languageForPath(action.target)
  if ((action.kind === 'tool' || action.kind === 'mcp') && looksLikeJson(code)) return 'json'
  return undefined
}

export interface HighlightedCodeProps {
  code: string
  action: PendingActionSummary
  className?: string
}

/**
 * Renders a monospace code block highlighted through DSH's shared Shiki core
 * when provided by the host entry point, falling back transparently to plain
 * text when a grammar is unknown, still lazy-loading, or unavailable.
 */
export function HighlightedCode({ code, action, className }: HighlightedCodeProps) {
  const runtime = React.useContext(CodeHighlightContext)
  const language = languageForPendingAction(action, code, runtime.languageForPath)
  const highlight = runtime.useCodeHighlighter(language)
  const lines = language ? highlight(code) : undefined

  return (
    <pre className={className} data-language={language || undefined}>
      <code>
        {lines
          ? lines.map((line, lineIndex) => (
              <React.Fragment key={lineIndex}>
                {lineIndex > 0 && '\n'}
                {line.map((span, spanIndex) => (
                  <span key={spanIndex} style={span.style}>
                    {span.text}
                  </span>
                ))}
              </React.Fragment>
            ))
          : code}
      </code>
    </pre>
  )
}
