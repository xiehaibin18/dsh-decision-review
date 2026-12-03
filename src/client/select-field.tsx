/** @jsxRuntime classic */
import * as React from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select.js'

interface SelectFieldProps<Value extends string> extends React.AriaAttributes {
  id: string
  items: readonly { value: Value; label: string }[]
  value: Value | null
  onChange: (value: Value) => void
  placeholder?: string
  className?: string
}

function scrollBoundaryOf(element: HTMLElement): DOMRect | null {
  let current = element.parentElement
  while (current && current !== document.documentElement) {
    const overflowY = getComputedStyle(current).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'hidden' || overflowY === 'clip') {
      return current.getBoundingClientRect()
    }
    current = current.parentElement
  }
  return null
}

function preferredSelectSide(trigger: HTMLButtonElement | null): 'top' | 'bottom' {
  if (!trigger) return 'bottom'
  const boundary = scrollBoundaryOf(trigger)
  if (!boundary) return 'bottom'
  const rect = trigger.getBoundingClientRect()
  const scale = trigger.offsetHeight > 0 ? rect.height / trigger.offsetHeight : 1
  const spaceBelow = boundary.bottom - rect.bottom
  const spaceAbove = rect.top - boundary.top
  return spaceBelow < 180 * scale && spaceAbove > spaceBelow ? 'top' : 'bottom'
}

export function SelectField<Value extends string>({
  id,
  items,
  value,
  onChange,
  placeholder,
  className,
  ...aria
}: SelectFieldProps<Value>) {
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)
  const [side, setSide] = React.useState<'top' | 'bottom'>('bottom')

  return (
    <Select<Value>
      items={[...items]}
      value={value}
      placeholder={placeholder}
      onOpenChange={(open) => {
        if (open) setSide(preferredSelectSide(triggerRef.current))
      }}
      onValueChange={(next) => {
        if (next !== null) onChange(next)
      }}
      modal={false}
    >
      <SelectTrigger ref={triggerRef} id={id} className={className} {...aria}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent side={side}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
