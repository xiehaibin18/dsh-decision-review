/** @jsxRuntime classic */
import {
  Slider as SliderPrimitive,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from '@ui-sdk/react/slider'
import * as React from 'react'
import { cn } from './utils.js'

type SliderProps = Omit<React.ComponentProps<typeof SliderPrimitive<number>>, 'className' | 'onValueChange'> & {
  className?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
  onValueChange?: (value: number) => void
}

export function Slider({
  className,
  'aria-labelledby': labelledBy,
  'aria-describedby': describedBy,
  onValueChange,
  ...props
}: SliderProps) {
  return (
    <SliderPrimitive<number>
      {...props}
      onValueChange={onValueChange ? (value) => onValueChange(value) : undefined}
      className={cn('dr:w-full', className)}
    >
      <SliderControl className="decision-review-slider-control dr:relative dr:flex dr:w-full dr:items-center dr:select-none">
        <SliderTrack className="decision-review-slider-track dr:relative dr:w-full">
          <SliderIndicator className="decision-review-slider-range" />
          <SliderThumb
            className="decision-review-slider-thumb"
            aria-labelledby={labelledBy}
            aria-describedby={describedBy}
          />
        </SliderTrack>
      </SliderControl>
    </SliderPrimitive>
  )
}
