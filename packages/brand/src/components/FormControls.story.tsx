import { useState } from 'react'
import { Checkbox } from './Checkbox'
import { Select } from './Select'
import { TextArea } from './TextArea'

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
]

/** Select, Checkbox and TextArea in every state. */
export function FormControls() {
  const [value, setValue] = useState('a')
  const [checked, setChecked] = useState(false)
  const [list, setList] = useState('')
  return (
    <div className='flex flex-col items-start gap-4 bg-tag-bg p-4'>
      <Select label='Model' options={options} value={value} onChange={setValue} />
      <Select label='Locked model' options={options} value='a' onChange={() => {}} disabled />
      <Select label='Refused model' options={options} value='a' onChange={() => {}} invalid />
      <Checkbox label='Linear' checked={checked} onChange={setChecked} />
      <Checkbox label='Locked' checked onChange={() => {}} disabled />
      <Checkbox label='Refused' checked onChange={() => {}} invalid />
      <TextArea label='List' value={list} onChange={setList} placeholder='owner/name' />
      <TextArea label='Locked list' value='a' onChange={() => {}} disabled />
      <TextArea label='Refused list' value='a' onChange={() => {}} invalid />
    </div>
  )
}
