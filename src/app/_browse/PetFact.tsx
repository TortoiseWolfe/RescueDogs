import type { ReactNode } from 'react';

/**
 * One fact in a pet's list (Sex, Size, Age). The name is read out by the
 * hidden <dt>; the visible "Sex: " label is hidden from screen readers so
 * the name is said once, not "Sex, Sex: Female" (#589).
 */
export default function PetFact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div>
      <dt className="sr-only">{label}</dt>
      <dd className="text-xs">
        <span className="text-base-content/80" aria-hidden="true">
          {label}:{' '}
        </span>
        {children}
      </dd>
    </div>
  );
}
