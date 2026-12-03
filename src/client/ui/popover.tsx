/** @jsxRuntime classic */
import {
  Popover as PopoverPrimitive,
  PopoverContent as PopoverContentPrimitive,
  PopoverTitle as PopoverTitlePrimitive,
  PopoverTrigger as PopoverTriggerPrimitive,
} from '@ui-sdk/react/popover'
import * as React from 'react'
import { cn } from './utils.js'

export const Popover = PopoverPrimitive

type PopoverTriggerProps = Omit<React.ComponentProps<typeof PopoverTriggerPrimitive>, 'className'> & {
  className?: string
}

export function PopoverTrigger({ className, ...props }: PopoverTriggerProps) {
  return <PopoverTriggerPrimitive {...props} className={className} />
}

type PopoverContentProps = Omit<React.ComponentProps<typeof PopoverContentPrimitive>, 'className'> & {
  className?: string
}

export function PopoverContent({
  className,
  container,
  align = 'center',
  side = 'bottom',
  sideOffset = 4,
  ...props
}: PopoverContentProps) {
  return (
    <PopoverContentPrimitive
      align={align}
      side={side}
      sideOffset={sideOffset}
      collisionPadding={8}
      container={container}
      className={cn('decision-review-popover dr:isolate', className)}
      {...props}
    />
  )
}

type PopoverTitleProps = Omit<React.ComponentProps<typeof PopoverTitlePrimitive>, 'className'> & {
  className?: string
}

export function PopoverTitle({ className, ...props }: PopoverTitleProps) {
  return <PopoverTitlePrimitive className={cn('decision-review-popover-title', className)} {...props} />
}
