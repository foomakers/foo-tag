export interface MeterProps {
  label: string
  value: number
  max: number
  /** The value in words, shown next to the label. */
  valueText: string
}

export function Meter({ label, value, max, valueText }: MeterProps) {
  const now = Math.min(value, max)
  return (
    <div className='tag-meter text-sm text-tag-text'>
      <div className='flex justify-between gap-4 font-semibold'>
        <span>{label}</span>
        <span>{valueText}</span>
      </div>
      <div
        role='meter'
        aria-label={label}
        aria-valuenow={now}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuetext={valueText}
        className='mt-2 h-2 overflow-hidden rounded-full bg-tag-border'>
        <div
          className='h-full bg-tag-primary'
          style={{ width: `${max > 0 ? (now * 100) / max : 100}%` }}
        />
      </div>
    </div>
  )
}
