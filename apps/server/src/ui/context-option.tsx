import type { ReactNode } from 'react';

export type ContextOptionPresentation = {
  label: string;
  meta: string;
  icon: ReactNode;
};

export function contextOptionLabel(option: ContextOptionPresentation | undefined) {
  if (!option) return 'Choose context';
  return (
    <span className="arcops-kumo-context-option">
      {option.icon}
      <span>
        <strong>{option.label}</strong>
        <small>{option.meta}</small>
      </span>
    </span>
  );
}

export function contextValueLabel(
  option: Pick<ContextOptionPresentation, 'label' | 'icon'> | undefined,
) {
  if (!option) return 'Choose context';
  return (
    <span className="arcops-kumo-context-value">
      {option.icon}
      <strong>{option.label}</strong>
    </span>
  );
}
