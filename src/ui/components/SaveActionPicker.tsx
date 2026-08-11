import type { SaveAction } from '@/storage/schema';
import { IconClose, IconKeep, IconSuspend } from '../icons';

const OPTIONS: {
  value: SaveAction;
  label: string;
  hint: string;
  Icon: typeof IconClose;
}[] = [
  {
    value: 'close',
    label: 'Close',
    hint: 'Save the tabs, then close them. This is what actually gives the memory back.',
    Icon: IconClose,
  },
  {
    value: 'suspend',
    label: 'Suspend',
    hint: 'Save the tabs and unload them. They stay in the strip; the memory is freed.',
    Icon: IconSuspend,
  },
  {
    value: 'keep',
    label: 'Keep',
    hint: 'Save the tabs and leave everything open.',
    Icon: IconKeep,
  },
];

interface Props {
  value: SaveAction;
  onChange: (action: SaveAction) => void;
}

export function SaveActionPicker({ value, onChange }: Props) {
  const active = OPTIONS.find((option) => option.value === value);

  return (
    <div className="picker-wrap">
      <div className="picker" role="radiogroup" aria-label="What happens to the tabs">
        {OPTIONS.map(({ value: option, label, Icon }) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={value === option}
            className={`picker-opt${value === option ? ' is-active' : ''}`}
            onClick={() => onChange(option)}
          >
            <Icon size={13} />
            {label}
          </button>
        ))}
      </div>
      <p className="picker-hint faint">{active?.hint}</p>
    </div>
  );
}
