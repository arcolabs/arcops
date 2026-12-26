import { describe, expect, test } from 'bun:test';

import { QueryRequestError } from '@/ui/query-request';
import {
  ALL_AUTOMATIC,
  stageAutomationErrorMessage,
  stageAutomationFormDirty,
  stageAutomationFormState,
  stageAutomationPolicyPayload,
} from './stage-automation-policy';

describe('stage automation policy state', () => {
  test('renders absent and malformed policies as all automatic', () => {
    expect(stageAutomationFormState(null)).toEqual({ form: ALL_AUTOMATIC, source: 'unset' });
    expect(stageAutomationFormState({ surfaces: { discovery: { mode: 'manual' } } })).toEqual({
      form: ALL_AUTOMATIC,
      source: 'malformed',
    });
  });

  test('maps configured surfaces to form state and back to the API document', () => {
    const form = stageAutomationFormState({
      schemaVersion: 1,
      surfaces: {
        scheduled_start: { mode: 'manual' },
        calendar_workday: { mode: 'automatic' },
        discovery: { mode: 'manual' },
        onboarding: { mode: 'automatic' },
      },
    }).form;
    expect(form.scheduled_start).toBe('manual');
    expect(stageAutomationPolicyPayload(form).surfaces.discovery.mode).toBe('manual');
    expect(stageAutomationFormDirty(form, ALL_AUTOMATIC)).toBe(true);
  });

  test('maps invalid and permission errors to operator messages', () => {
    expect(stageAutomationErrorMessage(new QueryRequestError(400, 'bad', null))).toBe(
      'The automation policy is invalid. Review each surface.',
    );
    expect(stageAutomationErrorMessage(new QueryRequestError(403, 'forbidden', null))).toBe(
      'Only workspace owners and admins can change automation policy.',
    );
  });
});
