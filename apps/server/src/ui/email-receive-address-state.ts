import type { EmailReceiveAddress } from '@/ui/query-options';

export type ReceiveAddressPresentation = {
  variant: 'success' | 'warning' | 'error' | 'neutral';
  label: string;
  detail: string | null;
};

export function receiveAddressPresentation(
  address: Pick<EmailReceiveAddress, 'status' | 'desired_enabled'>,
): ReceiveAddressPresentation {
  if (address.status === 'active' && address.desired_enabled === false) {
    return {
      variant: 'warning',
      label: 'Pending changes',
      detail: 'Will stop receiving after Apply',
    };
  }
  if (address.status === 'disabled' && address.desired_enabled === true) {
    return {
      variant: 'warning',
      label: 'Pending changes',
      detail: 'Will start receiving after Apply',
    };
  }
  if (address.status === 'draft') {
    return {
      variant: 'warning',
      label: 'Pending changes',
      detail: 'Saved; starts receiving after Review and Apply',
    };
  }
  if (address.status === 'disabled') {
    return { variant: 'neutral', label: 'Disabled', detail: null };
  }
  if (address.status === 'active') {
    return { variant: 'success', label: 'Active', detail: null };
  }
  if (address.status === 'error') {
    return { variant: 'error', label: 'Needs attention', detail: null };
  }
  return { variant: 'warning', label: 'Provider pending', detail: null };
}

export function hasPendingReceiveAddressChanges(
  addresses: Array<Pick<EmailReceiveAddress, 'status' | 'desired_enabled'>>,
): boolean {
  return addresses.some(
    (address) =>
      address.status === 'draft' ||
      (address.status === 'active' && address.desired_enabled === false) ||
      (address.status === 'disabled' && address.desired_enabled === true),
  );
}
