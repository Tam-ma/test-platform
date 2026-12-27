import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'

/**
 * Users table - stores user authentication and profile information
 */
export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  fullName: text('full_name'),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
  systemRole: text('system_role'), // platform-level role: null = regular user, 'super_admin' = platform admin
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * Organizations table - tenant accounts that own resources (api keys, model configs, usage).
 * Every user gets a personal organization on registration (isPersonal = true).
 */
export const organizations = sqliteTable('organizations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  domain: text('domain'), // optional, for SSO / email-domain matching
  email: text('email'),
  website: text('website'),
  status: text('status').notNull().default('active'), // active | inactive | suspended | deleted
  subscriptionTier: text('subscription_tier').notNull().default('free'),
  isPersonal: integer('is_personal', { mode: 'boolean' }).notNull().default(false),
  createdBy: text('created_by').references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * User ↔ Organization membership. Carries the per-org role and invitation status.
 * Uniqueness of (userId, organizationId) is enforced in MembershipService.
 */
export const userOrganizations = sqliteTable('user_organizations', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  role: text('role').notNull().default('member'), // owner | admin | member | viewer
  status: text('status').notNull().default('active'), // active | pending | invited | left
  invitationToken: text('invitation_token').unique(),
  invitedBy: text('invited_by').references(() => users.id),
  jobTitle: text('job_title'),
  department: text('department'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * Email verification tokens table
 */
export const verificationTokens = sqliteTable('verification_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * Password reset tokens table
 */
export const passwordResetTokens = sqliteTable('password_reset_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * API Keys table - stores user API keys for programmatic access
 */
export const apiKeys = sqliteTable('api_keys', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').references(() => organizations.id, { onDelete: 'cascade' }), // tenant that owns the key
  name: text('name').notNull(),
  description: text('description'),
  keyHash: text('key_hash').notNull().unique(),
  keyPrefix: text('key_prefix').notNull(),
  scopes: text('scopes').notNull(), // JSON array of strings
  rateLimit: integer('rate_limit').notNull().default(1000),
  expiresAt: integer('expires_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
  status: text('status').notNull().default('active'), // active | inactive | expired | revoked
  ipWhitelist: text('ip_whitelist'), // JSON array of IP addresses
})

/**
 * API Key Usage table - stores usage statistics for API keys
 */
export const apiKeyUsage = sqliteTable('api_key_usage', {
  id: text('id').primaryKey(),
  apiKeyId: text('api_key_id').notNull().references(() => apiKeys.id, { onDelete: 'cascade' }),
  timestamp: integer('timestamp', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  endpoint: text('endpoint').notNull(),
  method: text('method').notNull(),
  statusCode: integer('status_code').notNull(),
  responseTime: integer('response_time'), // milliseconds
  ipAddress: text('ip_address'),
})

// Type exports for TypeScript
export type User = typeof users.$inferSelect
export type InsertUser = typeof users.$inferInsert

export type Organization = typeof organizations.$inferSelect
export type InsertOrganization = typeof organizations.$inferInsert

export type UserOrganization = typeof userOrganizations.$inferSelect
export type InsertUserOrganization = typeof userOrganizations.$inferInsert

export type VerificationToken = typeof verificationTokens.$inferSelect
export type InsertVerificationToken = typeof verificationTokens.$inferInsert

export type PasswordResetToken = typeof passwordResetTokens.$inferSelect
export type InsertPasswordResetToken = typeof passwordResetTokens.$inferInsert

export type APIKey = typeof apiKeys.$inferSelect
export type InsertAPIKey = typeof apiKeys.$inferInsert

export type APIKeyUsage = typeof apiKeyUsage.$inferSelect
export type InsertAPIKeyUsage = typeof apiKeyUsage.$inferInsert

/**
 * Test Bank table - Pre-built tasks with ground truth solutions
 */
export const testBank = sqliteTable('test_bank', {
  id: text('id').primaryKey(), // kit tasks: '<slug>@<version>'

  // What kind of test this is (docs/agent-benchmark/TEST-STRUCTURE.md)
  format: text('format').notNull().default('prompt'), // 'prompt' (a model, one prompt) | 'agent-ticket' (an agent, a ticket in a repo)
  slug: text('slug'), // kit task name, e.g. 'expense-split'; one slug has many versions
  version: text('version'), // content hash of the task version
  status: text('status').notNull().default('active'), // 'active' | 'dropped' | 'retired'
  project: text('project'), // the app the ticket is about
  regressionOf: text('regression_of'), // the task version this one re-tests
  // What the prompt leaves open on purpose and the owner's fixed answer (JSON).
  // Hidden: never returned by public routes.
  clarification: text('clarification'),
  checkCounts: text('check_counts'), // JSON: { acceptance, regression, quality }

  // Task metadata
  language: text('language').notNull(), // 'typescript', 'python', 'csharp', 'java', 'go', 'ruby', 'rust'
  scenario: text('scenario').notNull(), // 'code-generation', 'test-generation', etc.
  difficulty: text('difficulty').notNull(), // 'easy', 'medium', 'hard' (base difficulty for general agent)

  // Task content
  title: text('title').notNull(),
  description: text('description').notNull(),
  prompt: text('prompt').notNull(),
  starterCode: text('starter_code'), // agent-ticket: the template bundle's R2 key and hash (JSON)

  // Ground truth. Hidden: only super admins and the kit's API key can read these.
  solution: text('solution').notNull(), // agent-ticket: the reference bundle's R2 key and hash (JSON)
  testSuite: text('test_suite').notNull(), // JSON string. agent-ticket: the hidden checks bundle (acceptance + quality)
  badVariants: text('bad_variants'), // agent-ticket: known-bad variants bundle, used to prove the checks work
  expectedMetrics: text('expected_metrics'), // JSON string

  // Role-based evaluation
  primaryRole: text('primary_role').notNull().default('developer'), // Primary role this task is designed for
  roleEvaluations: text('role_evaluations'), // JSON array of RoleEvaluation objects

  // Metadata
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  createdBy: text('created_by'),
  tags: text('tags'), // JSON array of strings
  source: text('source'),
}, (table) => [
  uniqueIndex('test_bank_slug_version_unique').on(table.slug, table.version),
  index('test_bank_format_status_idx').on(table.format, table.status),
])

/**
 * Benchmark Runs table - Groups results from same monthly run
 */
export const benchmarkRuns = sqliteTable('benchmark_runs', {
  id: text('id').primaryKey(),
  // A batch of runs. Private to its organization until published.
  organizationId: text('organization_id').references(() => organizations.id),
  label: text('label'),
  kitCommit: text('kit_commit'),
  rankingId: text('ranking_id'),
  appVersion: text('app_version'),
  policyHash: text('policy_hash'),
  driver: text('driver'), // how runs were driven: 'daemon', 'ui', 'agent-with-person', 'prompt'
  dryRun: integer('dry_run', { mode: 'boolean' }).notNull().default(false), // dry and real batches are never compared
  publishedAt: integer('published_at', { mode: 'timestamp' }),
  startedAt: integer('started_at', { mode: 'timestamp' }).notNull(),
  completedAt: integer('completed_at', { mode: 'timestamp' }),
  status: text('status').notNull().default('running'), // 'running', 'completed', 'failed'
  totalModels: integer('total_models').notNull(),
  totalTasks: integer('total_tasks').notNull(),
  metadata: text('metadata'), // JSON string, redacted
}, (table) => [
  index('benchmark_runs_org_idx').on(table.organizationId),
])

/**
 * Benchmark Results table - Historical results from benchmark runs
 */
export const benchmarkResults = sqliteTable('benchmark_results', {
  id: text('id').primaryKey(),
  runId: text('run_id').notNull().references(() => benchmarkRuns.id, { onDelete: 'cascade' }),

  runKey: text('run_key'), // the kit's run_id, e.g. 's1__orch-claude-opus-5-5__task-x__run-2'

  // Model info (captured at runtime). For agent runs: the orchestrator's model.
  modelId: text('model_id').notNull(),
  modelProvider: text('model_provider'), // agent runs: the agent, e.g. 'tamma-desktop', 'claude-code', 'codex'
  modelName: text('model_name'),
  agentVersion: text('agent_version'),
  setupId: text('setup_id'),
  setupLabel: text('setup_label'),
  runIndex: integer('run_index'),

  // How questions were handled (TEST-STRUCTURE.md)
  answerMode: text('answer_mode').notNull().default('one_shot'), // 'one_shot' | 'with_person'
  personReplies: integer('person_replies'),
  askedBeforeBuilding: integer('asked_before_building', { mode: 'boolean' }), // (a) asked about ambiguity unprompted before building
  ambiguityBehaviourPassed: integer('ambiguity_behaviour_passed', { mode: 'boolean' }), // (b) passed ambiguity.checked_by checks

  // Task reference
  taskId: text('task_id').notNull().references(() => testBank.id),
  starterSha256: text('starter_sha256'),
  testVersion: text('test_version'), // plain test version, e.g. 'v3', 'v4'
  checksVersion: text('checks_version'), // hidden checks version, separate from test_version
  effort: text('effort'), // fixed effort level for the run, e.g. 'medium', 'high', 'default'
  explicitExtra: integer('explicit_extra', { mode: 'boolean' }).notNull().default(false), // explicitly marked extra by caller
  isExtra: integer('is_extra', { mode: 'boolean' }).notNull().default(false), // past the first 3 valid runs for a key

  // Model response
  generatedCode: text('generated_code'),
  rawResponse: text('raw_response'),

  // Automated metrics
  compiles: integer('compiles', { mode: 'boolean' }), // agent runs: every kit check passed
  tooSlow: integer('too_slow', { mode: 'boolean' }), // agent runs: exceeded on-time limit or ceiling
  acceptancePassed: integer('acceptance_passed'),
  acceptanceTotal: integer('acceptance_total'),
  testPassRate: integer('test_pass_rate'), // 0-100. agent runs: the project's own tests (100 or 0)
  codeQualityScore: integer('code_quality_score'), // 0-1000 (0.00-10.00 * 100)
  latencyMs: integer('latency_ms'), // agent runs: active task wall time
  activeTaskMs: integer('active_task_ms'), // active task time (request to completion or stop)
  timeLimitMs: integer('time_limit_ms'), // configured ceiling / time limit
  totalElapsedMs: integer('total_elapsed_ms'), // total start-to-end elapsed time including harness overhead
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  costUsd: integer('cost_usd'), // in micro-dollars (multiply by 1000000)
  turns: integer('turns'),
  cacheReadTokens: integer('cache_read_tokens'),
  cacheWriteTokens: integer('cache_write_tokens'),
  costIsPartial: integer('cost_is_partial', { mode: 'boolean' }), // some usage had no known price

  // Agent run outcome (the kit's results file)
  outcome: text('outcome'),
  endReason: text('end_reason'),
  saidDone: integer('said_done', { mode: 'boolean' }),
  falseDone: integer('false_done', { mode: 'boolean' }), // said done, but the checks failed
  judgesAgreed: integer('judges_agreed', { mode: 'boolean' }),
  neededPerson: integer('needed_person'), // times the person was needed
  distinctRoles: integer('distinct_roles'),
  singleRoleRun: integer('single_role_run', { mode: 'boolean' }),
  filesChanged: integer('files_changed'),
  linesAdded: integer('lines_added'),
  linesRemoved: integer('lines_removed'),
  rawRef: text('raw_ref'), // R2 key of the full redacted results file

  // Multi-judge scores (0-1000, representing 0.00-10.00 * 100). Not set for agent runs: no blended score.
  staffScore: integer('staff_score'),
  userScore: integer('user_score'),
  selfReviewScore: integer('self_review_score'),
  teamReviewScore: integer('team_review_score'),

  // Final score (0-1000)
  finalScore: integer('final_score'),

  // Timestamps
  startedAt: integer('started_at', { mode: 'timestamp' }),
  completedAt: integer('completed_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
}, (table) => [
  uniqueIndex('benchmark_results_run_key_unique').on(table.runId, table.runKey),
  index('benchmark_results_task_idx').on(table.taskId),
])

/**
 * Staff Reviews table - Expert human evaluations
 */
export const staffReviews = sqliteTable('staff_reviews', {
  id: text('id').primaryKey(),
  reviewerId: text('reviewer_id').notNull().references(() => users.id),
  benchmarkResultId: text('benchmark_result_id').notNull().references(() => benchmarkResults.id, { onDelete: 'cascade' }),

  // Evaluation criteria (0-1000 each, representing 0.00-10.00 * 100)
  // Optional for agent runs, where the owner records whether the task is done.
  correctness: integer('correctness'),
  codeQuality: integer('code_quality'),
  bestPractices: integer('best_practices'),
  efficiency: integer('efficiency'),
  taskDone: integer('task_done', { mode: 'boolean' }),

  overallScore: integer('overall_score'), // 0-1000
  notes: text('notes'),
  reviewedAt: integer('reviewed_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * User Reviews table - Community feedback
 */
export const userReviews = sqliteTable('user_reviews', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  benchmarkResultId: text('benchmark_result_id').notNull().references(() => benchmarkResults.id, { onDelete: 'cascade' }),

  vote: text('vote').notNull(), // 'upvote' | 'downvote'
  comment: text('comment'),

  reviewedAt: integer('reviewed_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * Judge Reviews table - LLM agent team evaluations
 */
export const judgeReviews = sqliteTable('judge_reviews', {
  id: text('id').primaryKey(),
  benchmarkResultId: text('benchmark_result_id').notNull().references(() => benchmarkResults.id, { onDelete: 'cascade' }),

  judgeModel: text('judge_model').notNull(), // e.g., 'claude-fable-5-2'
  judgeRole: text('judge_role').notNull(), // the judge's name, e.g. 'fable', 'neon'
  score: integer('score').notNull(), // 0-1000. Kit verdicts: quality 1-5 stored x100
  weight: integer('weight').notNull(), // 0-1000. Kit verdicts: equal, never used in a blend
  reasoning: text('reasoning'),
  criticalIssues: text('critical_issues'), // JSON array. Kit verdicts: per-heading scores
  suggestions: text('suggestions'), // JSON array. Kit verdicts: per-heading reasons

  // Kit verdict fields
  taskDone: integer('task_done', { mode: 'boolean' }),
  testsPass: integer('tests_pass', { mode: 'boolean' }),
  testsEvidence: text('tests_evidence'),
  status: text('status'), // e.g. 'ok', 'failed', 'timed_out'
  changedItsCopy: integer('changed_its_copy', { mode: 'boolean' }), // the judge edited the code it was judging
  rubricVersion: text('rubric_version'),
  seconds: integer('seconds'),
  costUsd: integer('cost_usd'), // micro-dollars

  reviewedAt: integer('reviewed_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
}, (table) => [
  index('judge_reviews_result_idx').on(table.benchmarkResultId),
])

/**
 * Judges - who judges runs. Data, not code: change the panel without a deploy.
 */
export const judges = sqliteTable('judges', {
  id: text('id').primaryKey(), // e.g. 'fable'
  modelId: text('model_id').notNull(), // e.g. 'claude-fable-5-2'
  vendor: text('vendor').notNull(), // to flag a judge judging its own vendor's model
  tool: text('tool').notNull(), // what it runs through, e.g. 'claude-code', 'antigravity', 'codex'
  rubricVersion: text('rubric_version').notNull(),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * Per run and role: which account and model did the work, and what it cost (kit: ai.by_role)
 */
export const runRoleUsage = sqliteTable('run_role_usage', {
  id: text('id').primaryKey(),
  benchmarkResultId: text('benchmark_result_id').notNull().references(() => benchmarkResults.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // e.g. 'orchestrator', 'architect', 'developer', 'judge', 'person'
  accountLabel: text('account_label'), // stable label like 'claude-1', never the account name
  modelId: text('model_id'),
  turns: integer('turns'),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  cacheReadTokens: integer('cache_read_tokens'),
  cacheWriteTokens: integer('cache_write_tokens'),
  seconds: integer('seconds'),
  costUsd: integer('cost_usd'), // micro-dollars; null when the price is unknown
}, (table) => [
  index('run_role_usage_result_idx').on(table.benchmarkResultId),
])

/**
 * Per run: each check and whether it passed (kit: kit_checks.checks, quality results)
 */
export const runChecks = sqliteTable('run_checks', {
  id: text('id').primaryKey(),
  benchmarkResultId: text('benchmark_result_id').notNull().references(() => benchmarkResults.id, { onDelete: 'cascade' }),
  checkId: text('check_id').notNull(),
  kind: text('kind').notNull(), // 'acceptance' | 'ambiguity' | 'regression' | 'test' | 'lint' | 'guard' | 'quality' | 'ui_quality' | 'machine_leak'
  pass: integer('pass', { mode: 'boolean' }).notNull(),
  passedCount: integer('passed_count'),
  totalCount: integer('total_count'),
  detail: text('detail'),
}, (table) => [
  index('run_checks_result_idx').on(table.benchmarkResultId),
])

/**
 * Per run: every question, permission request and interruption, and the answer given
 * (kit: needed_person.list; prompt runner: ask_person calls)
 */
export const runEvents = sqliteTable('run_events', {
  id: text('id').primaryKey(),
  benchmarkResultId: text('benchmark_result_id').notNull().references(() => benchmarkResults.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(), // order within the run
  at: integer('at'), // seconds from the start of the run
  kind: text('kind').notNull(), // 'question' | 'permission' | 'done' | 'cannot_continue' | 'interruption'
  stage: text('stage'), // workflow stage, when known
  askedBy: text('asked_by'), // 'workflow' | 'orchestrator' | 'model'; null when the kit didn't say
  detectedBy: text('detected_by'), // 'tool' (ask_person) | 'person_model'
  question: text('question'),
  answer: text('answer'),
  beforeBuilding: integer('before_building', { mode: 'boolean' }),
}, (table) => [
  index('run_events_result_idx').on(table.benchmarkResultId),
])

/**
 * Per run: recordings and timelines in private R2
 */
export const runMedia = sqliteTable('run_media', {
  id: text('id').primaryKey(),
  benchmarkResultId: text('benchmark_result_id').notNull().references(() => benchmarkResults.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(), // 'video' | 'timeline'
  r2Key: text('r2_key').notNull(),
  sizeBytes: integer('size_bytes'),
  sha256: text('sha256'),
  durationSeconds: integer('duration_seconds'),
  reviewedForPublishing: integer('reviewed_for_publishing', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
}, (table) => [
  index('run_media_result_idx').on(table.benchmarkResultId),
])

// Type exports for TypeScript
export type TestBankTask = typeof testBank.$inferSelect
export type InsertTestBankTask = typeof testBank.$inferInsert

export type BenchmarkRun = typeof benchmarkRuns.$inferSelect
export type InsertBenchmarkRun = typeof benchmarkRuns.$inferInsert

export type BenchmarkResult = typeof benchmarkResults.$inferSelect
export type InsertBenchmarkResult = typeof benchmarkResults.$inferInsert

export type StaffReview = typeof staffReviews.$inferSelect
export type InsertStaffReview = typeof staffReviews.$inferInsert

export type UserReview = typeof userReviews.$inferSelect
export type InsertUserReview = typeof userReviews.$inferInsert

export type JudgeReview = typeof judgeReviews.$inferSelect
export type InsertJudgeReview = typeof judgeReviews.$inferInsert

export type Judge = typeof judges.$inferSelect
export type InsertJudge = typeof judges.$inferInsert
export type RunRoleUsage = typeof runRoleUsage.$inferSelect
export type InsertRunRoleUsage = typeof runRoleUsage.$inferInsert
export type RunCheck = typeof runChecks.$inferSelect
export type InsertRunCheck = typeof runChecks.$inferInsert
export type RunEvent = typeof runEvents.$inferSelect
export type InsertRunEvent = typeof runEvents.$inferInsert
export type RunMedia = typeof runMedia.$inferSelect
export type InsertRunMedia = typeof runMedia.$inferInsert

/**
 * LLM Models table - Global catalog of available AI models
 */
export const llmModels = sqliteTable('llm_models', {
  id: text('id').primaryKey(), // e.g., 'anthropic/claude-3-5-sonnet-20241022'

  // Provider info
  provider: text('provider').notNull(), // 'anthropic', 'openai', 'google', 'mistral', 'cohere', etc.
  modelName: text('model_name').notNull(), // 'claude-3-5-sonnet-20241022', 'gpt-4-turbo', etc.
  displayName: text('display_name').notNull(), // 'Claude 3.5 Sonnet', 'GPT-4 Turbo', etc.

  // API configuration
  apiEndpoint: text('api_endpoint'), // Base API URL. Null for models used only through an agent
  apiVersion: text('api_version'), // API version if applicable

  // Model capabilities
  contextWindow: integer('context_window'), // Max tokens in context; null when unknown
  maxOutputTokens: integer('max_output_tokens'), // Max output tokens; null when unknown
  supportsStreaming: integer('supports_streaming', { mode: 'boolean' }).notNull().default(true),
  supportsFunctions: integer('supports_functions', { mode: 'boolean' }).notNull().default(false),
  supportsVision: integer('supports_vision', { mode: 'boolean' }).notNull().default(false),

  // Pricing (in micro-dollars per 1M tokens)
  // Null when unknown: shown as unknown, never as zero.
  inputPricePer1M: integer('input_price_per_1m'), // e.g., 3000000 for $3.00
  outputPricePer1M: integer('output_price_per_1m'), // e.g., 15000000 for $15.00

  // Model metadata
  releaseDate: integer('release_date', { mode: 'timestamp' }),
  deprecated: integer('deprecated', { mode: 'boolean' }).notNull().default(false),
  deprecationDate: integer('deprecation_date', { mode: 'timestamp' }),
  replacementModelId: text('replacement_model_id'),

  // Performance hints
  recommendedTemperature: integer('recommended_temperature'), // 0-1000 (representing 0.00-1.00 * 1000)
  recommendedTopP: integer('recommended_top_p'), // 0-1000

  // Tags and categorization
  tags: text('tags'), // JSON array: ['fast', 'high-quality', 'cost-effective', 'vision', 'long-context']
  description: text('description'),

  // Status
  status: text('status').notNull().default('active'), // 'active', 'beta', 'deprecated', 'disabled'

  // Timestamps
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * User Model Configurations table - User-specific API keys and preferences
 */
export const userModelConfigs = sqliteTable('user_model_configs', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').references(() => organizations.id, { onDelete: 'cascade' }), // tenant that owns the config
  modelId: text('model_id').notNull().references(() => llmModels.id, { onDelete: 'cascade' }),

  // API credentials (encrypted)
  apiKey: text('api_key').notNull(), // Encrypted API key
  apiKeyLastFour: text('api_key_last_four').notNull(), // Last 4 chars for display

  // User preferences (override defaults)
  customTemperature: integer('custom_temperature'), // 0-1000
  customMaxTokens: integer('custom_max_tokens'),
  customSystemPrompt: text('custom_system_prompt'),

  // Usage limits
  monthlyBudgetUsd: integer('monthly_budget_usd'), // in micro-dollars
  dailyRequestLimit: integer('daily_request_limit'),

  // Settings
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  nickname: text('nickname'), // User-friendly name
  notes: text('notes'),

  // Timestamps
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
})

/**
 * Model Usage table - Track API usage per user per model
 */
export const modelUsage = sqliteTable('model_usage', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').references(() => organizations.id, { onDelete: 'cascade' }), // tenant the usage is billed to
  userModelConfigId: text('user_model_config_id').references(() => userModelConfigs.id, { onDelete: 'set null' }),
  modelId: text('model_id').notNull().references(() => llmModels.id),

  // Usage data
  requestType: text('request_type').notNull(), // 'benchmark', 'chat', 'completion', etc.
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  totalTokens: integer('total_tokens').notNull(),

  // Cost calculation
  // In micro-dollars. Null when the model's price is unknown.
  inputCostUsd: integer('input_cost_usd'),
  outputCostUsd: integer('output_cost_usd'),
  totalCostUsd: integer('total_cost_usd'),

  // Performance
  latencyMs: integer('latency_ms'),
  success: integer('success', { mode: 'boolean' }).notNull(),
  errorMessage: text('error_message'),

  // Metadata
  metadata: text('metadata'), // JSON: benchmark ID, task ID, etc.

  // Timestamp
  timestamp: integer('timestamp', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

/**
 * System Configuration table - Platform-level settings
 */
export const systemConfig = sqliteTable('system_config', {
  id: text('id').primaryKey(),

  // System user for benchmarks
  systemUserId: text('system_user_id').references(() => users.id),

  // Default models for various purposes
  defaultBenchmarkModelId: text('default_benchmark_model_id').references(() => llmModels.id),
  defaultJudgeModelId: text('default_judge_model_id').references(() => llmModels.id),

  // Rate limiting
  globalRateLimit: integer('global_rate_limit').notNull().default(10000), // requests per hour
  perUserRateLimit: integer('per_user_rate_limit').notNull().default(1000),

  // Feature flags
  features: text('features'), // JSON object

  // Timestamps
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
})

// Type exports for TypeScript
export type LLMModel = typeof llmModels.$inferSelect
export type InsertLLMModel = typeof llmModels.$inferInsert

export type UserModelConfig = typeof userModelConfigs.$inferSelect
export type InsertUserModelConfig = typeof userModelConfigs.$inferInsert

export type ModelUsage = typeof modelUsage.$inferSelect
export type InsertModelUsage = typeof modelUsage.$inferInsert

export type SystemConfig = typeof systemConfig.$inferSelect
export type InsertSystemConfig = typeof systemConfig.$inferInsert

/**
 * Mithqal OIDC pending sign-in requests (strongly consistent in D1; single-use via DELETE ... RETURNING).
 */
export const oidcRequests = sqliteTable('oidc_requests', {
  stateSha256: text('state_sha256').primaryKey(),
  browserSha256: text('browser_sha256').notNull(),
  issuer: text('issuer').notNull(),
  verifier: text('verifier').notNull(),
  nonce: text('nonce').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (table) => [
  index('oidc_requests_expires_idx').on(table.expiresAt),
])

/**
 * Mithqal OIDC sessions (strongly consistent in D1 for immediate revocation on logout).
 */
export const oidcSessions = sqliteTable('oidc_sessions', {
  tokenSha256: text('token_sha256').primaryKey(),
  sub: text('sub').notNull(),
  issuer: text('issuer').notNull(),
  orgId: text('org_id').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (table) => [
  index('oidc_sessions_expires_idx').on(table.expiresAt),
])
