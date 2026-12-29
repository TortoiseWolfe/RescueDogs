import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import PetFact from './PetFact';

describe('PetFact (#589)', () => {
  it('names the fact once for a screen reader', () => {
    render(
      <dl>
        <PetFact label="Size">Medium</PetFact>
      </dl>
    );

    expect(screen.getByRole('term')).toHaveTextContent('Size');
    // The visible label is hidden from assistive tech, so only the value is read with it.
    expect(screen.getByRole('definition')).toHaveAccessibleName('');
    expect(screen.getByRole('definition').textContent).toBe('Size: Medium');
    expect(screen.getByText('Size:', { exact: false })).toHaveAttribute(
      'aria-hidden',
      'true'
    );
  });

  it.each(['PetDetailView.tsx', 'SpeciesBrowseView.tsx'])(
    '%s builds its Sex, Size and Age facts with PetFact',
    (file) => {
      const source = readFileSync(resolve(__dirname, file), 'utf8');
      expect(source).toContain("import PetFact from './PetFact';");
      expect(source).not.toMatch(
        /className="text-base-content\/80">\s*(Sex|Size|Age):/
      );
    }
  );

  it('still shows the visible label and the value', () => {
    render(
      <dl>
        <PetFact label="Age">2 years</PetFact>
      </dl>
    );

    expect(screen.getByText('Age:', { exact: false })).toBeVisible();
    expect(screen.getByText('2 years', { exact: false })).toBeVisible();
  });
});
