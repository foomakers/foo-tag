import type { ReactNode } from 'react'

export interface TableProps {
  /** Accessible name. */
  label: string
  head: ReactNode[]
  /** The first cell of each row names the row. */
  rows: ReactNode[][]
}

export function Table({ label, head, rows }: TableProps) {
  return (
    <div
      role='region'
      aria-label={label}
      tabIndex={0}
      className='overflow-x-auto rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tag-primary'>
      <table aria-label={label} className='tag-table w-full text-left text-sm text-tag-text'>
        <thead>
          <tr className='border-b border-tag-border'>
            {head.map((cell, i) => (
              <th key={i} scope='col' className='px-2 py-3 font-semibold text-tag-muted'>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, ...cells], i) => (
            <tr key={i} className='border-b border-tag-border'>
              <th scope='row' className='px-2 py-3 font-normal'>
                {name}
              </th>
              {cells.map((cell, j) => (
                <td key={j} className='px-2 py-3'>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
