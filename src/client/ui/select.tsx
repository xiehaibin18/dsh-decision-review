/** @jsxRuntime classic */
import {
  Select as SelectPrimitive,
  SelectContent as SelectContentPrimitive,
  SelectItem as SelectItemPrimitive,
  SelectItemIndicator,
  SelectItemText,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue as SelectValuePrimitive,
} from '@ui-sdk/react/select'
import * as React from 'react'
import { cn } from './utils.js'

export const Select = SelectPrimitive

export function SelectValue(props: React.ComponentProps<typeof SelectValuePrimitive>) {
  return <SelectValuePrimitive {...props} />
}

type SelectTriggerProps = Omit<React.ComponentProps<typeof SelectTriggerPrimitive>, 'className' | 'children'> & {
  className?: string
  children?: React.ReactNode
}

export function SelectTrigger({ className, children, ...props }: SelectTriggerProps) {
  return (
    <SelectTriggerPrimitive
      {...props}
      className={cn(
        'decision-review-control decision-review-input dr:flex dr:min-h-[32px] dr:w-full dr:min-w-0 dr:items-center dr:justify-between dr:gap-[8px] dr:rounded-[var(--decision-review-radius)] dr:px-[10px] dr:py-[6px] dr:text-start dr:select-none dr:enabled:cursor-pointer dr:disabled:cursor-not-allowed dr:disabled:opacity-55',
        className,
      )}
    >
      {children}
      <Chevron />
    </SelectTriggerPrimitive>
  )
}

type SelectContentProps = Omit<React.ComponentProps<typeof SelectContentPrimitive>, 'className'> & {
  className?: string
}

export function SelectContent({ className, children, container, ...props }: SelectContentProps) {
  return (
    <SelectContentPrimitive
      side="bottom"
      sideOffset={4}
      align="start"
      alignItemWithTrigger={false}
      collisionPadding={6}
      container={container}
      {...props}
      className={cn(
        'decision-review-select-content dr:isolate dr:max-h-(--available-height) dr:w-(--anchor-width) dr:overflow-x-hidden dr:overflow-y-auto dr:rounded-[var(--decision-review-radius)] dr:p-[4px]',
        className,
      )}
    >
      {children}
    </SelectContentPrimitive>
  )
}

type SelectItemProps<T extends string = string> = Omit<
  React.ComponentProps<typeof SelectItemPrimitive<T>>,
  'className' | 'children'
> & {
  className?: string
  children?: React.ReactNode
}

export function SelectItem<T extends string = string>({ className, children, ...props }: SelectItemProps<T>) {
  return (
    <SelectItemPrimitive<T>
      {...props}
      className={cn(
        'decision-review-select-item dr:relative dr:flex dr:w-full dr:cursor-default dr:items-center dr:justify-between dr:gap-[8px] dr:rounded-[var(--decision-review-item-radius)] dr:px-[8px] dr:py-[6px] dr:select-none dr:data-disabled:pointer-events-none dr:data-disabled:opacity-55',
        className,
      )}
    >
      <SelectItemText>{children}</SelectItemText>
      <SelectItemIndicator className="decision-review-select-indicator">
        <svg
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <path d="m5 12 4 4L19 6" />
        </svg>
      </SelectItemIndicator>
    </SelectItemPrimitive>
  )
}

function Chevron({ up, ...props }: React.ComponentPropsWithoutRef<'svg'> & { up?: boolean }) {
  return (
    <svg
      {...props}
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="decision-review-select-chevron dr:pointer-events-none dr:shrink-0"
    >
      <path d={up ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'} />
    </svg>
  )
}
