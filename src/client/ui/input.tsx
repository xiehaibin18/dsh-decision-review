/** @jsxRuntime classic */
import { Input as InputPrimitive } from '@ui-sdk/react/input'
import * as React from 'react'
import { cn } from './utils.js'

type InputProps = Omit<React.ComponentProps<typeof InputPrimitive>, 'className'> & {
  className?: string
}

export function Input({ className, type, ...props }: InputProps) {
  return (
    <InputPrimitive
      {...props}
      type={type}
      className={cn(
        'decision-review-control decision-review-input dr:block dr:min-h-[32px] dr:w-full dr:min-w-0 dr:rounded-[var(--decision-review-radius)] dr:px-[10px] dr:py-[6px] dr:disabled:cursor-not-allowed dr:disabled:opacity-55',
        className,
      )}
    />
  )
}
