import {
  STATUS_LABELS,
  STATUS_ORDER,
  type ApplicationStatus,
} from '@/types/applications';

export interface HeroStatusStep {
  label: string;
  state:
    | 'done'
    | 'current'
    | 'upcoming'
    | 'approved'
    | 'not_selected'
    | 'withdrawn';
}

/** Most recently updated application. The list query is newest-created, not newest-updated. */
export function pickLatestApplication<T extends { status_changed_at: string }>(
  applications: readonly T[]
): T | null {
  if (applications.length === 0) return null;
  return applications.reduce((latest, application) =>
    Date.parse(application.status_changed_at) >
    Date.parse(latest.status_changed_at)
      ? application
      : latest
  );
}

/** Still waiting on the shelter: Submitted through Home Visit. */
const OPEN_STATUSES: ReadonlySet<ApplicationStatus> = new Set([
  'submitted',
  'under_review',
  'reference_check',
  'home_visit',
]);

/**
 * Homepage card input. A shelter login can also have submitted applications,
 * so membership never hides the card. An application whose pet row is missing
 * is skipped so one bad embed cannot blank the rest. Open applications win:
 * closing one on adoption bumps status_changed_at, and a closed application
 * must not hide one the adopter is still waiting on.
 */
export function applicationForHeroCard<
  T extends {
    status: ApplicationStatus;
    status_changed_at: string;
    pets: { name: string } | null;
  },
>(applications: readonly T[]): T | null {
  const withPet = applications.filter((application) =>
    Boolean(application.pets?.name)
  );
  const open = withPet.filter((application) =>
    OPEN_STATUSES.has(application.status)
  );
  return pickLatestApplication(open.length > 0 ? open : withPet);
}

/**
 * Compact pipeline for the homepage card. The full StatusTimeline also
 * renders the update history, which is too tall to sit under the hero
 * buttons, so this keeps the same labels and the same terminal-step swap.
 * Without history, a closed application is only known to have been
 * submitted, so the stages after Submitted stay unfilled.
 */
export function heroStatusSteps(status: ApplicationStatus): HeroStatusStep[] {
  if (status === 'not_selected' || status === 'withdrawn') {
    const prior = STATUS_ORDER.slice(0, -1).map(
      (key, idx): HeroStatusStep => ({
        label: STATUS_LABELS[key],
        state: idx === 0 ? 'done' : 'upcoming',
      })
    );
    return [...prior, { label: STATUS_LABELS[status], state: status }];
  }

  if (status === 'approved') {
    return STATUS_ORDER.map((key, idx) => ({
      label: STATUS_LABELS[key],
      state: idx === STATUS_ORDER.length - 1 ? 'approved' : 'done',
    }));
  }

  const currentIdx = STATUS_ORDER.indexOf(status);
  return STATUS_ORDER.map((key, idx) => ({
    label: STATUS_LABELS[key],
    state:
      idx < currentIdx ? 'done' : idx === currentIdx ? 'current' : 'upcoming',
  }));
}
