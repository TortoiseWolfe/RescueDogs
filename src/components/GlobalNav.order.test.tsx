import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useAuth } from '@/contexts/AuthContext';
import { GlobalNav } from './GlobalNav';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: vi.fn(),
}));

vi.mock('@/hooks/useUserProfile', () => ({
  useUserProfile: () => ({ profile: null }),
}));

vi.mock('@/hooks/useUnreadCount', () => ({
  useUnreadCount: () => 0,
}));

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({}),
}));

vi.mock('@/services/admin/admin-auth-service', () => ({
  AdminAuthService: class {
    checkIsAdmin = vi.fn().mockResolvedValue(false);
  },
}));

vi.mock('@/components/atomic/AnimatedLogo', () => ({
  AnimatedLogo: ({ text, className }: { text: string; className?: string }) => (
    <span className={className}>{text}</span>
  ),
}));

vi.mock('@/components/atomic/AvatarDisplay', () => ({
  default: () => <span data-testid="avatar" />,
}));

/** True when `a` comes before `b` in the page's code order (which is Tab order). */
function isBefore(a: Element, b: Element): boolean {
  return Boolean(
    a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
  );
}

describe('GlobalNav role menus: Tab order and landmark (#585)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (useAuth as ReturnType<typeof vi.fn>).mockReturnValue({
      user: null,
      signOut: vi.fn(),
      isLoading: false,
      isAuthenticated: false,
    });
  });

  it.each(['Browse Pets', 'For Adopters', 'For Shelters'])(
    'puts %s inside the Main navigation',
    (name) => {
      render(<GlobalNav />);

      const main = screen.getByRole('navigation', { name: 'Main' });
      const trigger = screen.getByRole('button', { name });
      expect(main.contains(trigger)).toBe(true);
    }
  );

  it('reaches the three role menus before the right-side buttons', () => {
    render(<GlobalNav />);

    const logo = screen.getByRole('link', { name: /raised paws home/i });
    const messages = screen.getByRole('button', { name: /^messages$/i });
    const triggers = ['Browse Pets', 'For Adopters', 'For Shelters'].map(
      (name) => screen.getByRole('button', { name })
    );

    for (const trigger of triggers) {
      expect(isBefore(logo, trigger)).toBe(true);
      expect(isBefore(trigger, messages)).toBe(true);
    }
    expect(isBefore(triggers[0], triggers[1])).toBe(true);
    expect(isBefore(triggers[1], triggers[2])).toBe(true);
  });
});
