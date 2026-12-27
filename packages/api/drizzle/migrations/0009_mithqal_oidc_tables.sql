CREATE TABLE `oidc_requests` (
	`state_sha256` text PRIMARY KEY NOT NULL,
	`browser_sha256` text NOT NULL,
	`issuer` text NOT NULL,
	`verifier` text NOT NULL,
	`nonce` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `oidc_sessions` (
	`token_sha256` text PRIMARY KEY NOT NULL,
	`sub` text NOT NULL,
	`issuer` text NOT NULL,
	`org_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
