import { Link } from '@tanstack/react-router';
import { CaretRightIcon } from '@phosphor-icons/react';

export function IntegrationBreadcrumb({
  parentLabel,
  parentHref,
  currentLabel,
}: {
  parentLabel: string;
  parentHref: string;
  currentLabel: string;
}) {
  return (
    <nav className="arcops-provider-breadcrumb" aria-label="Breadcrumb">
      <Link to={parentHref}>{parentLabel}</Link>
      <CaretRightIcon aria-hidden="true" />
      <span aria-current="page">{currentLabel}</span>
    </nav>
  );
}
