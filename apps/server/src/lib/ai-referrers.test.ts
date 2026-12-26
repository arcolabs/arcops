import { describe, expect, test } from 'bun:test';
import { classifyAiReferrer } from './ai-referrers';

describe('classifyAiReferrer', () => {
  test('matches referrer domains across major AI engines', () => {
    expect(classifyAiReferrer('chatgpt.com', null)).toBe('chatgpt');
    expect(classifyAiReferrer('chat.openai.com', null)).toBe('chatgpt');
    expect(classifyAiReferrer('www.perplexity.ai', null)).toBe('perplexity');
    expect(classifyAiReferrer('claude.ai', null)).toBe('claude');
    expect(classifyAiReferrer('gemini.google.com', null)).toBe('gemini');
    expect(classifyAiReferrer('copilot.microsoft.com', null)).toBe('copilot');
    expect(classifyAiReferrer('chat.deepseek.com', null)).toBe('deepseek');
    expect(classifyAiReferrer('grok.com', null)).toBe('grok');
    expect(classifyAiReferrer('phind.com', null)).toBe('other_ai');
  });

  test('falls back to utm_source when browser strips Referer header', () => {
    expect(classifyAiReferrer(null, 'chatgpt.com')).toBe('chatgpt');
    expect(classifyAiReferrer('', 'PERPLEXITY')).toBe('perplexity');
    expect(classifyAiReferrer('direct', 'claude.ai')).toBe('claude');
  });

  test('does not misclassify ordinary search/social domains', () => {
    expect(classifyAiReferrer('www.google.com', null)).toBeNull();
    expect(classifyAiReferrer('bing.com', null)).toBeNull();
    expect(classifyAiReferrer('reddit.com', null)).toBeNull();
    expect(classifyAiReferrer(null, null)).toBeNull();
  });

  test('handles full URLs and trailing dots cleanly', () => {
    expect(classifyAiReferrer('https://chatgpt.com/c/abc123', null)).toBe('chatgpt');
    expect(classifyAiReferrer('perplexity.ai.', null)).toBe('perplexity');
  });
});
