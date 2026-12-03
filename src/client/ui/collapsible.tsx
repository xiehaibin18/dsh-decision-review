/** @jsxRuntime classic */
import {
  Collapsible as CollapsiblePrimitive,
  CollapsiblePanel as CollapsiblePanelPrimitive,
  CollapsibleTrigger as CollapsibleTriggerPrimitive,
} from '@ui-sdk/react/collapsible'
import * as React from 'react'
import { cn } from './utils.js'

type CollapsibleProps = Omit<React.ComponentProps<typeof CollapsiblePrimitive>, 'className'> & {
  className?: string
}

export function Collapsible({ className, ...props }: CollapsibleProps) {
  return <CollapsiblePrimitive {...props} className={className} />
}

type CollapsibleTriggerProps = Omit<React.ComponentProps<typeof CollapsibleTriggerPrimitive>, 'className'> & {
  className?: string
}

export function CollapsibleTrigger({ className, ...props }: CollapsibleTriggerProps) {
  return <CollapsibleTriggerPrimitive {...props} className={cn(className)} />
}

type CollapsiblePanelProps = Omit<React.ComponentProps<typeof CollapsiblePanelPrimitive>, 'className'> & {
  className?: string
}

export function CollapsiblePanel({ className, ...props }: CollapsiblePanelProps) {
  return <CollapsiblePanelPrimitive {...props} className={cn(className)} />
}
