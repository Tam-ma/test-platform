// Base input/output prices in USD per million tokens from the benchmark pricing file.
// Check OpenAI and Google ids against each vendor's /models list before seeding remote.
const catalog = [
  ['anthropic', 'claude-fable-5-2', 'Claude Fable 5.2', 8, 40],
  ['anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', 4, 20],
  ['anthropic', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', 2, 10],
  ['anthropic', 'claude-haiku-5-5', 'Claude Haiku 5.5', 0.1, 0.5],
  ['openai', 'gpt-6.2-astra', 'GPT-6.2 Astra', null, null],
  ['openai', 'gpt-6.2-sol', 'GPT-6.2 Sol', null, null],
  ['openai', 'gpt-6.1-terra', 'GPT-6.1 Terra', 1, 5],
  ['openai', 'gpt-6-luna', 'GPT-6 Luna', 0.1, 0.5],
  ['google', 'gemini-4-carbon', 'Gemini 4 Carbon', null, null],
  ['google', 'gemini-4-neon', 'Gemini 4 Neon', null, null],
  ['google', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen', null, null],
] as const

const providerDefaults = {
  anthropic: { apiEndpoint: 'https://api.anthropic.com/v1/messages', apiVersion: '2023-06-01', contextWindow: 1_000_000 },
  openai: { apiEndpoint: 'https://api.openai.com/v1/responses', apiVersion: null, contextWindow: 1_050_000 },
  google: { apiEndpoint: 'https://generativelanguage.googleapis.com/v1beta', apiVersion: null, contextWindow: null },
}

export function buildModelRows() {
  return catalog.map(([provider, modelName, displayName, input, output]) => ({
    id: `${provider}/${modelName}`,
    provider,
    modelName,
    displayName,
    ...providerDefaults[provider],
    maxOutputTokens: provider === 'google' ? null : 128_000,
    supportsFunctions: 1,
    supportsVision: 1,
    inputPricePer1M: input === null ? null : Math.round(input * 1_000_000),
    outputPricePer1M: output === null ? null : Math.round(output * 1_000_000),
  }))
}
