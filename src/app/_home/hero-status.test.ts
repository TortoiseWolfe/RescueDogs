import { describe, expect, it } from 'vitest';
import {
  applicationForHeroCard,
  heroStatusSteps,
  pickLatestApplication,
} from './hero-status';

describe('pickLatestApplication', () => {
  it('returns null when the adopter has no applications', () => {
    expect(pickLatestApplication([])).toBeNull();
  });

  it('picks the most recently updated application, not the newest created', () => {
    const olderUpdate = {
      id: 'new-file',
      status_changed_at: '2026-11-01T00:00:00.000Z',
    };
    const newerUpdate = {
      id: 'old-file',
      status_changed_at: '2026-11-12T00:00:00.000Z',
    };
    expect(pickLatestApplication([olderUpdate, newerUpdate])?.id).toBe(
      'old-file'
    );
  });
});

describe('applicationForHeroCard', () => {
  it('keeps an application even when the account is also shelter staff', () => {
    const submitted = {
      id: 'app-1',
      status: 'submitted' as const,
      status_changed_at: '2026-11-12T00:00:00.000Z',
      pets: { name: 'Dallys' },
    };
    expect(applicationForHeroCard([submitted])?.id).toBe('app-1');
  });

  it('skips an application whose pet embed is missing', () => {
    const missingPet = {
      id: 'orphan',
      status: 'submitted' as const,
      status_changed_at: '2026-11-13T00:00:00.000Z',
      pets: null,
    };
    const withPet = {
      id: 'real',
      status: 'submitted' as const,
      status_changed_at: '2026-11-12T00:00:00.000Z',
      pets: { name: 'Duke-a-Roni' },
    };
    expect(applicationForHeroCard([missingPet, withPet])?.id).toBe('real');
  });

  it('prefers an open application over one closed more recently', () => {
    const closedLater = {
      id: 'closed',
      status: 'not_selected' as const,
      status_changed_at: '2026-11-14T00:00:00.000Z',
      pets: { name: 'Biscuit' },
    };
    const stillOpen = {
      id: 'open',
      status: 'reference_check' as const,
      status_changed_at: '2026-11-10T00:00:00.000Z',
      pets: { name: 'Dallys' },
    };
    expect(applicationForHeroCard([closedLater, stillOpen])?.id).toBe('open');
  });

  it('falls back to a closed application when none is open', () => {
    const closed = {
      id: 'closed',
      status: 'withdrawn' as const,
      status_changed_at: '2026-11-14T00:00:00.000Z',
      pets: { name: 'Biscuit' },
    };
    expect(applicationForHeroCard([closed])?.id).toBe('closed');
  });
});

describe('heroStatusSteps', () => {
  it('uses the real pipeline labels and marks the current stage', () => {
    const steps = heroStatusSteps('home_visit');
    expect(steps.map((step) => step.label)).toEqual([
      'Submitted',
      'Under Review',
      'Reference Check',
      'Home Visit',
      'Approved',
    ]);
    expect(steps.find((step) => step.label === 'Home Visit')?.state).toBe(
      'current'
    );
    expect(steps.find((step) => step.label === 'Submitted')?.state).toBe(
      'done'
    );
    expect(steps.find((step) => step.label === 'Approved')?.state).toBe(
      'upcoming'
    );
  });

  it('replaces Approved when the application ends another way', () => {
    const steps = heroStatusSteps('not_selected');
    expect(steps.map((step) => step.label)).toEqual([
      'Submitted',
      'Under Review',
      'Reference Check',
      'Home Visit',
      'Not Selected',
    ]);
    expect(steps.at(-1)?.state).toBe('not_selected');
  });

  it('does not claim a closed application reached stages it may have skipped', () => {
    for (const closed of ['not_selected', 'withdrawn'] as const) {
      const steps = heroStatusSteps(closed);
      expect(steps.find((step) => step.label === 'Submitted')?.state).toBe(
        'done'
      );
      for (const label of ['Under Review', 'Reference Check', 'Home Visit']) {
        expect(steps.find((step) => step.label === label)?.state).toBe(
          'upcoming'
        );
      }
    }
  });

  it('marks only Approved in green and the earlier stages done', () => {
    const steps = heroStatusSteps('approved');
    expect(steps.at(-1)?.state).toBe('approved');
    expect(steps.slice(0, -1).every((step) => step.state === 'done')).toBe(
      true
    );
  });
});
