import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ApplicationQuestion, AvailablePet } from '@/types/applications';
import { AdopterApplicationFlow } from './AdopterApplicationFlow';

// Drafts for this form are sensitive, so they go to sessionStorage whatever the
// consent says. The mock only keeps the consent lookup out of the way.
vi.mock('@/utils/consent', () => ({
  canUseCookies: vi.fn(() => false),
}));

const DRAFT_KEY = 'adopt:application:user-1';
const STORAGE_KEY = `draft:v1:${DRAFT_KEY}`;

const nameQuestion: ApplicationQuestion = {
  id: 'con.full_name',
  category: 'contact',
  sort_order: 101,
  wording: 'Full name',
  answer_type: 'text',
  choices: null,
  fields: null,
  follow_up: null,
  show_if: null,
  parent_id: null,
  species: 'any',
  pet_tag: null,
  sensitivity: 'normal',
  is_locked: true,
  is_flaggable: false,
  always_optional: false,
  retired_at: null,
};

const adultsQuestion: ApplicationQuestion = {
  ...nameQuestion,
  id: 'hh.adults_count',
  category: 'household',
  sort_order: 401,
  wording: 'How many adults live in your home?',
  answer_type: 'number',
};

const pets = [
  { id: 'pet-1', shelter_id: 'shelter-1', name: 'Biscuit', species: 'dog' },
  { id: 'pet-2', shelter_id: 'shelter-1', name: 'Mochi', species: 'dog' },
] as unknown as AvailablePet[];

function renderFlow(
  extra: Partial<ComponentProps<typeof AdopterApplicationFlow>> = {}
) {
  return render(
    <AdopterApplicationFlow
      pets={pets}
      preselectedPetId="pet-1"
      savedAnswers={new Map()}
      bank={[nameQuestion]}
      shownByShelter={new Map([['shelter-1', ['con.full_name']]])}
      fallbackName="Dana"
      draftKey={DRAFT_KEY}
      onSubmit={vi.fn()}
      {...extra}
    />
  );
}

describe('AdopterApplicationFlow draft', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('saves typed answers to sessionStorage and restores them after a remount', async () => {
    const first = renderFlow();
    fireEvent.change(screen.getByLabelText(/Full name/), {
      target: { value: 'Dana Adopter' },
    });
    await waitFor(
      () => expect(sessionStorage.getItem(STORAGE_KEY)).not.toBeNull(),
      { timeout: 3000 }
    );
    const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) as string);
    expect(stored.data.answers['con.full_name']).toBe('Dana Adopter');
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    first.unmount();

    renderFlow();
    await waitFor(() =>
      expect(screen.getByTestId('draft-notice')).toHaveTextContent('Restored')
    );
  });

  it('lets a ?pet= link win over the pet saved in the draft', async () => {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        data: {
          petId: 'pet-1',
          answers: { 'con.full_name': 'Dana Adopter' },
          shareReferences: true,
        },
      })
    );
    const onPetIdChange = vi.fn();
    renderFlow({ preselectedPetId: 'pet-2', onPetIdChange });
    await waitFor(() =>
      expect(screen.getByTestId('draft-notice')).toBeTruthy()
    );
    expect(onPetIdChange).toHaveBeenCalledWith('pet-2');
    expect(onPetIdChange).not.toHaveBeenCalledWith('pet-1');
  });

  it('removes the stored draft when the adopter discards it', async () => {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        data: {
          petId: 'pet-1',
          answers: { 'con.full_name': 'Dana Adopter' },
          shareReferences: true,
        },
      })
    );
    renderFlow();
    const discard = await screen.findByRole('button', {
      name: 'Discard draft',
    });
    fireEvent.click(discard);
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(screen.queryByTestId('draft-notice')).toBeNull();
  });

  it('stores nothing and shows no notice without a draft key', async () => {
    renderFlow({ draftKey: null });
    fireEvent.change(screen.getByLabelText(/Full name/), {
      target: { value: 'Dana Adopter' },
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(sessionStorage.length).toBe(0);
    expect(screen.queryByTestId('draft-notice')).toBeNull();
  });

  it('prefills saved answers on the questions step so they can be edited (#509)', () => {
    renderFlow({
      savedAnswers: new Map([['con.full_name', 'Dana Saved']]),
    });
    expect(screen.getByLabelText(/Full name/)).toHaveValue('Dana Saved');
  });

  it('shows a profile-limit message on a saved one-character name (#460)', () => {
    renderFlow({
      savedAnswers: new Map([['con.full_name', 'D']]),
    });
    expect(screen.getByLabelText(/Full name/)).toHaveValue('D');
    expect(
      screen.getByText('Enter a name between 2 and 100 characters')
    ).toBeTruthy();
  });

  it('blocks Review when a saved household count is outside the table limit (#460)', () => {
    renderFlow({
      bank: [nameQuestion, adultsQuestion],
      shownByShelter: new Map([
        ['shelter-1', ['con.full_name', 'hh.adults_count']],
      ]),
      savedAnswers: new Map<string, unknown>([
        ['con.full_name', 'Dana Adopter'],
        ['hh.adults_count', 25],
      ]),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review application' }));
    expect(screen.getByText('Enter a whole number from 1 to 20')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'New answers' })).toBeNull();
  });
});

const hasCurrentQuestion: ApplicationQuestion = {
  ...nameQuestion,
  id: 'pet.has_current',
  category: 'pets',
  sort_order: 701,
  wording: 'Do you have pets living in your home now?',
  answer_type: 'yes_no',
};

const currentPetsQuestion: ApplicationQuestion = {
  ...nameQuestion,
  id: 'pet.current',
  category: 'pets',
  sort_order: 702,
  wording: 'Tell us about the pets in your home',
  answer_type: 'repeat',
  show_if: { question: 'pet.has_current', in: [true] },
  is_locked: false,
};

const secondaryPhoneQuestion: ApplicationQuestion = {
  ...nameQuestion,
  id: 'con.phone_secondary',
  category: 'contact',
  sort_order: 130,
  wording: 'Secondary phone',
  answer_type: 'text',
  always_optional: true,
  is_locked: false,
};

describe('AdopterApplicationFlow withdrawn answers (#513 / #514)', () => {
  afterEach(() => {
    cleanup();
  });

  it('omits saved pet.current when the adopter answers No to current pets (#513)', async () => {
    const onSubmit = vi.fn();
    renderFlow({
      onSubmit,
      bank: [nameQuestion, hasCurrentQuestion, currentPetsQuestion],
      shownByShelter: new Map([
        ['shelter-1', ['con.full_name', 'pet.has_current', 'pet.current']],
      ]),
      savedAnswers: new Map<string, unknown>([
        ['con.full_name', 'Dana Adopter'],
        ['pet.has_current', true],
        ['pet.current', { legacy_note: '2 cats' }],
      ]),
    });

    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review application' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const payload = onSubmit.mock.calls[0][0];
    expect(payload.removeAnswerIds).toContain('pet.current');
    expect(payload.snapshotOmitQuestionIds).toContain('pet.current');
    expect(payload.answers).not.toHaveProperty('pet.current');
    expect(payload.profile.other_pets).toBeNull();
  });

  it('omits a cleared prefilled optional answer (#514)', async () => {
    const onSubmit = vi.fn();
    renderFlow({
      onSubmit,
      bank: [nameQuestion, secondaryPhoneQuestion],
      shownByShelter: new Map([
        ['shelter-1', ['con.full_name', 'con.phone_secondary']],
      ]),
      savedAnswers: new Map<string, unknown>([
        ['con.full_name', 'Dana Adopter'],
        ['con.phone_secondary', '555-0100'],
      ]),
    });

    fireEvent.change(screen.getByLabelText(/Secondary phone/), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review application' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const payload = onSubmit.mock.calls[0][0];
    expect(payload.removeAnswerIds).toContain('con.phone_secondary');
    expect(payload.snapshotOmitQuestionIds).toContain('con.phone_secondary');
  });
});

const hasYardQuestion: ApplicationQuestion = {
  ...nameQuestion,
  id: 'yrd.has_yard',
  category: 'yard',
  sort_order: 501,
  wording: 'Do you have a yard?',
  answer_type: 'yes_no',
};

const fencedQuestion: ApplicationQuestion = {
  ...nameQuestion,
  id: 'yrd.fenced',
  category: 'yard',
  sort_order: 502,
  wording: 'Is the yard fenced?',
  answer_type: 'choice',
  choices: ['fully', 'partly', 'no'],
  show_if: { question: 'yrd.has_yard', in: [true] },
  is_locked: false,
};

const fenceDetailsQuestion: ApplicationQuestion = {
  ...nameQuestion,
  id: 'yrd.fence_details',
  category: 'yard',
  sort_order: 503,
  wording: 'Describe the fence',
  answer_type: 'text',
  show_if: { question: 'yrd.fenced', in: ['fully', 'partly'] },
  is_locked: false,
};

describe('AdopterApplicationFlow withdrawn answers two steps down (#590)', () => {
  afterEach(() => {
    cleanup();
  });

  function renderYardFlow(onSubmit: ReturnType<typeof vi.fn>) {
    return renderFlow({
      onSubmit,
      bank: [
        nameQuestion,
        hasYardQuestion,
        fencedQuestion,
        fenceDetailsQuestion,
      ],
      shownByShelter: new Map([
        [
          'shelter-1',
          ['con.full_name', 'yrd.has_yard', 'yrd.fenced', 'yrd.fence_details'],
        ],
      ]),
      savedAnswers: new Map<string, unknown>([
        ['con.full_name', 'Dana Adopter'],
        ['yrd.has_yard', true],
        ['yrd.fenced', 'fully'],
        ['yrd.fence_details', '6 ft wood'],
      ]),
    });
  }

  it('hides the fence questions on the form when the adopter answers No to a yard', () => {
    renderYardFlow(vi.fn());
    expect(screen.queryByLabelText(/Describe the fence/)).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'No' }));

    expect(screen.queryByLabelText(/Describe the fence/)).toBeNull();
    expect(screen.queryByText('Is the yard fenced?')).toBeNull();
  });

  it('sends neither the fence answer nor the fence details after No to a yard', async () => {
    const onSubmit = vi.fn();
    renderYardFlow(onSubmit);

    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review application' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const payload = onSubmit.mock.calls[0][0];
    expect(payload.removeAnswerIds).toEqual(
      expect.arrayContaining(['yrd.fenced', 'yrd.fence_details'])
    );
    expect(payload.snapshotOmitQuestionIds).toEqual(
      expect.arrayContaining(['yrd.fenced', 'yrd.fence_details'])
    );
    expect(payload.answers).not.toHaveProperty('yrd.fence_details');
  });
});
