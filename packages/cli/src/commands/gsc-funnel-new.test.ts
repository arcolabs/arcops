import { describe, expect, test } from 'bun:test';
import {
  formatFunnelResultRows,
  formatFunnelStepsSummary,
  parseFunnelStepsArg,
} from './funnel';

describe('parseFunnelStepsArg', () => {
  test('parses compact comma-separated type:value format', () => {
    expect(parseFunnelStepsArg('pageview:/,event:signup,event:checkout_completed')).toEqual([
      { type: 'pageview', value: '/' },
      { type: 'event', value: 'signup' },
      { type: 'event', value: 'checkout_completed' },
    ]);
  });

  test('parses JSON step arrays with optional labels', () => {
    const raw = JSON.stringify([
      { type: 'pageview', value: '/pricing', label: 'Pricing' },
      { type: 'event', value: 'checkout_started', label: 'Checkout' },
    ]);
    expect(parseFunnelStepsArg(raw)).toEqual([
      { type: 'pageview', value: '/pricing', label: 'Pricing' },
      { type: 'event', value: 'checkout_started', label: 'Checkout' },
    ]);
  });

  test('rejects fewer than 2 steps or malformed types', () => {
    expect(parseFunnelStepsArg('pageview:/')).toBeNull();
    expect(parseFunnelStepsArg('click:/,event:signup')).toBeNull();
    expect(parseFunnelStepsArg('')).toBeNull();
  });
});

describe('funnel show formatters', () => {
  test('formatFunnelStepsSummary formats step objects without [object Object]', () => {
    const summary = formatFunnelStepsSummary([
      { type: 'pageview', value: '/', label: 'Landing' },
      { type: 'event', value: 'welcome_checkout_click' },
    ]);
    expect(summary).toBe('pageview:/ (Landing) -> event:welcome_checkout_click');
    expect(summary).not.toContain('[object Object]');
    expect(formatFunnelStepsSummary([])).toBe('-');
    expect(formatFunnelStepsSummary(null)).toBe('-');
  });

  test('formatFunnelResultRows renders counts and conversion percentages cleanly', () => {
    const rows = formatFunnelResultRows([
      {
        index: 0,
        type: 'pageview',
        value: '/',
        label: 'Landing Page',
        visitors: 199,
        conv_from_first: 1,
        conv_from_prev: 1,
        drop_off: 0,
      },
      {
        index: 1,
        type: 'pageview',
        value: '/app/welcome',
        label: 'Welcome Paywall',
        visitors: 30,
        conv_from_first: 0.1507537688,
        conv_from_prev: 0.1507537688,
        drop_off: 169,
      },
      {
        index: 2,
        type: 'event',
        value: 'welcome_checkout_click',
        visitors: 0,
        conv_from_first: 0,
        conv_from_prev: 0,
        drop_off: 30,
      },
    ]);
    expect(rows).toEqual([
      {
        step: 1,
        label: 'Landing Page',
        target: 'pageview:/',
        visitors: 199,
        conv_prev: '100%',
        conv_total: '100%',
        drop_off: 0,
      },
      {
        step: 2,
        label: 'Welcome Paywall',
        target: 'pageview:/app/welcome',
        visitors: 30,
        conv_prev: '15.1%',
        conv_total: '15.1%',
        drop_off: 169,
      },
      {
        step: 3,
        label: '-',
        target: 'event:welcome_checkout_click',
        visitors: 0,
        conv_prev: '0%',
        conv_total: '0%',
        drop_off: 30,
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain('[object Object]');
  });
});
