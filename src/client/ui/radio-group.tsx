/** @jsxRuntime classic */
import { Radio, RadioGroup as RadioGroupPrimitive, RadioIndicator } from '@ui-sdk/react/radio'
import * as React from 'react'
import { cn } from './utils.js'

type RadioGroupProps<Value extends string> = Omit<
  React.ComponentProps<typeof RadioGroupPrimitive<Value>>,
  'className' | 'onValueChange'
> & {
  className?: string
  onValueChange?: (value: Value) => void
}

export function RadioGroup<Value extends string>({ className, onValueChange, ...props }: RadioGroupProps<Value>) {
  return (
    <RadioGroupPrimitive<Value>
      {...props}
      onValueChange={
        onValueChange
          ? (next) => {
              if (next !== null) onValueChange(next)
            }
          : undefined
      }
      className={cn('decision-review-radio-group dr:w-full', className)}
    />
  )
}

type RadioGroupItemProps = Omit<React.ComponentProps<typeof Radio>, 'className' | 'children'> & {
  className?: string
  children?: React.ReactNode
}

export function RadioGroupItem({ children, className, ...props }: RadioGroupItemProps) {
  return (
    <Radio
      {...props}
      className={cn(
        'decision-review-control decision-review-radio-item dr:flex dr:min-w-0 dr:items-center dr:gap-[8px] dr:rounded-[var(--decision-review-radius)] dr:px-[10px] dr:py-[6px] dr:text-start dr:enabled:cursor-pointer',
        className,
      )}
    >
      <span className="decision-review-radio-mark" aria-hidden="true">
        <RadioIndicator className="decision-review-radio-indicator" />
      </span>
      <span>{children}</span>
    </Radio>
  )
}
