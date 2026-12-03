/** @jsxRuntime classic */
import { Textarea as TextareaPrimitive } from '@ui-sdk/react/textarea'
import * as React from 'react'
import { cn } from './utils.js'

type TextareaProps = Omit<React.ComponentProps<typeof TextareaPrimitive>, 'className'> & {
  className?: string
}

export function Textarea({ className, ...props }: TextareaProps) {
  return (
    <TextareaPrimitive
      {...props}
      className={cn(
        'decision-review-control decision-review-input dr:block dr:min-h-[64px] dr:w-full dr:min-w-0 dr:resize-y dr:rounded-[var(--decision-review-radius)] dr:px-[10px] dr:py-[6px] dr:disabled:cursor-not-allowed dr:disabled:opacity-55',
        className,
      )}
    />
  )
}
