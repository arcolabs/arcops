import { Select } from '@base-ui/react/select';
import { CaretDownIcon as FiChevronDown, CheckIcon as FiCheck } from '@phosphor-icons/react';

export type SelectMenuOption = {
  value: string;
  label: string;
  meta?: string;
  group?: string;
  icon?: React.ReactNode;
};

type SelectMenuProps = {
  value: string;
  options: SelectMenuOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  id?: string;
  className?: string;
  disabled?: boolean;
  busy?: boolean;
};

export function SelectMenu({
  value,
  options,
  onChange,
  ariaLabel,
  id,
  className,
  disabled = false,
  busy = false,
}: SelectMenuProps) {
  const selected = options.find((option) => option.value === value) ?? options[0];
  const ungrouped = options.filter((option) => !option.group);
  const groups = Array.from(
    new Set(options.flatMap((option) => (option.group ? [option.group] : []))),
  );
  const renderOption = (option: SelectMenuOption) => (
    <Select.Item value={option.value} className="select-menu-option" key={option.value}>
      <span className="select-menu-option-main">
        {option.icon}
        <span className="select-menu-option-copy">
          <Select.ItemText>{option.label}</Select.ItemText>
          {option.meta && <small>{option.meta}</small>}
        </span>
      </span>
      <Select.ItemIndicator className="select-menu-indicator">
        <FiCheck aria-hidden="true" />
      </Select.ItemIndicator>
    </Select.Item>
  );

  return (
    <Select.Root
      value={value}
      onValueChange={(nextValue) => {
        if (nextValue && nextValue !== value) onChange(nextValue);
      }}
      disabled={disabled || busy}
    >
      <div className={`select-menu${className ? ` ${className}` : ''}`}>
        <Select.Trigger id={id} className="select-menu-trigger" aria-label={ariaLabel}>
          <span className="select-menu-trigger-main">
            {selected?.icon}
            <span className="select-menu-value">
              <strong>{selected?.label ?? 'Select'}</strong>
              {selected?.meta && <small>{selected.meta}</small>}
            </span>
          </span>
          <Select.Icon className="select-menu-icon">
            {busy ? (
              <span className="spin" aria-hidden="true" />
            ) : (
              <FiChevronDown aria-hidden="true" />
            )}
          </Select.Icon>
        </Select.Trigger>
        <Select.Portal>
          <Select.Positioner
            className="select-menu-positioner"
            sideOffset={5}
            align="start"
            alignItemWithTrigger={false}
          >
            <Select.Popup
              className={`select-menu-popover${className?.includes('context-switcher') ? ' context-switcher-popover' : ''}`}
              aria-label={ariaLabel}
            >
              <Select.List>
                {ungrouped.map(renderOption)}
                {groups.map((group) => (
                  <Select.Group className="select-menu-group" key={group}>
                    <Select.GroupLabel className="select-menu-group-label">
                      {group}
                    </Select.GroupLabel>
                    {options.filter((option) => option.group === group).map(renderOption)}
                  </Select.Group>
                ))}
              </Select.List>
            </Select.Popup>
          </Select.Positioner>
        </Select.Portal>
      </div>
    </Select.Root>
  );
}
