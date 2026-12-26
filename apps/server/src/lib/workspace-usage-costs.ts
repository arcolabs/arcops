type ModelPrice = {
  inputMissPerMillion: number;
  inputHitPerMillion: number;
  outputPerMillion: number;
};

const DEEPSEEK_FLASH: ModelPrice = {
  inputMissPerMillion: 2,
  inputHitPerMillion: 0.04,
  outputPerMillion: 8,
};
const DEEPSEEK_V4_PRO: ModelPrice = {
  inputMissPerMillion: 9,
  inputHitPerMillion: 0.3,
  outputPerMillion: 27,
};
const MODEL_PRICES: Record<string, ModelPrice> = {
  'deepseek-flash': DEEPSEEK_FLASH,
  'deepseek-v4-flash': DEEPSEEK_FLASH,
  'deepseek-v4.1-flash': DEEPSEEK_FLASH,
  'deepseek-v4-pro': DEEPSEEK_V4_PRO,
};
const CNY_PER_USD = 7;
const SDK_ESTIMATE_TO_REAL_DEEPSEEK = 0.1;

export const SITE_MONTHLY_BUDGET_USD_DEFAULT = 30;
export const WORK_CARD_BUDGET_USD_DEFAULT = 10;
export const MONTHLY_BUDGET_STOP_REASON = 'monthly_budget';

function priceFor(model: string | null | undefined): ModelPrice | null {
  if (!model) return null;
  const key = model.trim().toLowerCase();
  return MODEL_PRICES[key] ?? null;
}

export type ModelUsage = {
  model: string | null | undefined;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  estimatedCostUsd?: number | null;
};

export function realCostUsd(usage: ModelUsage): number {
  const price = priceFor(usage.model);
  const estimate = Math.max(0, Number(usage.estimatedCostUsd ?? 0) || 0);
  if (!price) return estimate;
  const input = Number(usage.inputTokens ?? 0) || 0;
  const output = Number(usage.outputTokens ?? 0) || 0;
  const cached = Number(usage.cacheReadTokens ?? 0) || 0;
  if (input + output + cached <= 0) return estimate * SDK_ESTIMATE_TO_REAL_DEEPSEEK;
  const cny =
    (input * price.inputMissPerMillion +
      cached * price.inputHitPerMillion +
      output * price.outputPerMillion) /
    1_000_000;
  return cny / CNY_PER_USD;
}

export function codingReceiptCostUsd(agent: Record<string, unknown> | null | undefined): number {
  if (!agent) return 0;
  return realCostUsd({
    model: typeof agent.model === 'string' ? agent.model : null,
    inputTokens: Number(agent.inputTokens ?? 0),
    outputTokens: Number(agent.outputTokens ?? 0),
    cacheReadTokens: Number(agent.cacheReadTokens ?? 0),
    estimatedCostUsd: Number(agent.estimatedCostUsd ?? 0),
  });
}

export function monthStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
