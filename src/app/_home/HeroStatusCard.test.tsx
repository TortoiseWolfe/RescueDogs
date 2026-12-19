import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useAuth } from '@/contexts/AuthContext';
import HeroStatusCard from './HeroStatusCard';

const getMyApplications = vi.fn();

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: vi.fn(),
}));

vi.mock('@/lib/supabase/client', () => ({
  supabase: {},
}));

vi.mock('@/services/applications', () => ({
  ApplicationService: class {
    getMyApplications = getMyApplications;
  },
}));

function application(status: string) {
  return {
    id: 'app-1',
    status,
    status_changed_at: '2026-11-16T12:00:00Z',
    pets: { name: 'Dallys' },
  };
}

describe('HeroStatusCard link name (#588)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (useAuth as ReturnType<typeof vi.fn>).mockReturnValue({
      user: { id: 'user-1' },
      isLoading: false,
    });
  });

  it('names the pet, the current stage and the visible "View status" words', async () => {
    getMyApplications.mockResolvedValue([application('reference_check')]);
    render(<HeroStatusCard />);

    expect(
      await screen.findByRole('link', {
        name: /Your application\s*Dallys\s*Current stage: Reference Check\.\s*View status/,
      })
    ).toBeInTheDocument();
  });

  it('keeps the visible words inside the name, for voice control (WCAG 2.5.3)', async () => {
    getMyApplications.mockResolvedValue([application('under_review')]);
    render(<HeroStatusCard />);

    const link = await screen.findByRole('link');
    expect(link).not.toHaveAttribute('aria-label');
  });

  it('hides the dots-and-labels list from screen readers', async () => {
    getMyApplications.mockResolvedValue([application('reference_check')]);
    const { container } = render(<HeroStatusCard />);
    await screen.findByRole('link');

    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(container.querySelector('ul')).toHaveAttribute(
      'aria-hidden',
      'true'
    );
  });
});
