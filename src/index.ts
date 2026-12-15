import { waitUntil } from "cloudflare:workers";
import { OAuthError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { authorizeHandler } from "./auth/handler";
import { type GrantProps, grantRefFromRequest, isGrantProps } from "./auth/props";
import { ACCESS_TOKEN_TTL_SECONDS, RefreshInProgress, renewUserToken } from "./auth/refresh";
import { ReauthorizationRequired } from "./auth/user-oauth";
import { handleWebhook } from "./auth/webhook";
import { installationStatus } from "./db/tenants";
import { checkQuota } from "./db/usage";
import { type AppEnv, publicUrl } from "./env";
import { createCredentials } from "./github/credentials";
import { problem } from "./http";
import { createGitHubIssuesServer } from "./tools";

const MCP_ROUTE = "/mcp";

export const MCP_HANDLER_OPTIONS = {
	route: MCP_ROUTE,
	// The handler's default Origin check accepts only localhost and the
	// workers.dev host, so browser-based clients (a hosted MCP Inspector, the
	// AI Playground) got 403 with a valid token. The check guards against
	// cookie-carrying cross-site requests. Here every request carries a bearer
	// token the OAuth provider has already checked, and no cookie is ever read,
	// so there is nothing for it to protect.
	allowedOriginHostnames: "*",
} as const;

/**
 * Deliberately far shorter than the eight hours GitHub gives a user token. The
 * MCP token always expires first, which forces every refresh through
 * `tokenExchangeCallback` — the one place that can actually persist the new
 * GitHub token pair. See the note on `TokenSource.renew` in github/client.ts for
 * why refreshing anywhere else would brick the grant.
 */
const ACCESS_TOKEN_TTL = ACCESS_TOKEN_TTL_SECONDS;

/** Under GitHub's ~6 month refresh window, so ours never outlives theirs. */
const REFRESH_TOKEN_TTL = 150 * 24 * 60 * 60;

/**
 * Refresh the GitHub token once it has less than this left. It must exceed
 * `ACCESS_TOKEN_TTL`: an MCP token issued without a refresh carries the
 * current GitHub token for its whole life, so a smaller margin let an MCP
 * token outlive the GitHub token inside it, and every call made with it in
 * that window got a 401 from GitHub (#76).
 */
const REFRESH_SKEW_SECONDS = ACCESS_TOKEN_TTL + 15 * 60;

/** The shortest MCP token lifetime the OAuth provider accepts. */
const MIN_ACCESS_TOKEN_TTL = 60;

/**
 * An MCP token lifetime that ends before the GitHub token it carries expires,
 * with a margin, so the client refreshes before GitHub starts refusing it.
 */
function accessTokenTtlFor(githubExpiresAt: number, now: number): number {
	const remaining = Math.floor(githubExpiresAt - now - 5 * 60);
	if (!Number.isFinite(remaining)) {
		return ACCESS_TOKEN_TTL;
	}
	return Math.max(MIN_ACCESS_TOKEN_TTL, Math.min(ACCESS_TOKEN_TTL, remaining));
}

/**
 * Runs only for requests the OAuth provider has already authenticated, so the
 * bearer token here is one we issued — the GitHub tokens arrive out of band in
 * `ctx.props` and never travel with the request.
 */
const mcpApiHandler = {
	async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
		const props = ctx.props;

		if (!isGrantProps(props)) {
			return problem(
				401,
				"This grant carries no GitHub credentials. Reconnect to authorise again.",
			);
		}

		// Checked on every request rather than trusting the check made at connect
		// time, so uninstalling the app disables grants that were already issued.
		// 401 rather than 403, because MCP clients read that as "re-run OAuth".
		const status = await installationStatus(env, props.installationId);
		if (status !== "active") {
			return new Response(
				JSON.stringify({
					error:
						`The GitHub App installation for ${props.accountLogin} is ${status}. ` +
						`Reinstall the app and reconnect the connector.`,
				}),
				{
					status: 401,
					headers: {
						"Content-Type": "application/json",
						"WWW-Authenticate": 'Bearer error="invalid_token"',
					},
				},
			);
		}

		// Refused before any GitHub request happens, so an over-quota tenant costs
		// us nothing but a D1 read.
		const quota = await checkQuota(env, props.installationId);
		if (!quota.allowed) {
			return problem(
				429,
				`This connection has used its monthly allowance of ${quota.limit} tool calls. ` +
					`It resets at ${quota.resetsAt}.`,
			);
		}

		const botLogin = `${env.GITHUB_APP_SLUG}[bot]`;
		const server = createGitHubIssuesServer({
			env,
			creds: createCredentials(env, props, botLogin),
			tenant: {
				installationId: props.installationId,
				accountLogin: props.accountLogin,
				accountType: props.accountType,
				appSlug: env.GITHUB_APP_SLUG,
				botLogin,
				login: props.login,
				userId: props.userId,
				grant: grantRefFromRequest(request),
			},
			waitUntil: (promise) => ctx.waitUntil(promise),
		});

		return createMcpHandler(() => server, MCP_HANDLER_OPTIONS)(request, env, ctx);
	},
};

/**
 * The OAuth provider. Built on the first request rather than at module load,
 * because its protected resource (RFC 9728) comes from `PUBLIC_URL`. Bindings
 * are constant for an isolate's lifetime, so one instance serves every request.
 */
let provider: OAuthProvider<AppEnv> | undefined;

function getProvider(env: AppEnv): OAuthProvider<AppEnv> {
	provider ??= new OAuthProvider<AppEnv>({
		apiHandlers: { [MCP_ROUTE]: mcpApiHandler },
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/token",
		clientRegistrationEndpoint: "/register",
		defaultHandler: authorizeHandler as any,

		/**
		 * The audience every token is bound to. 0.x advertised the path a client
		 * connected to, `<PUBLIC_URL>/mcp`, and stored that in each grant, so this
		 * must stay exactly that for existing grants to keep working.
		 */
		resourceMetadata: { resource: `${publicUrl(env)}${MCP_ROUTE}` },

		/**
		 * The single place a GitHub user token is ever refreshed. Doing it here means
		 * the replacement pair is written back into the grant, which is exactly what
		 * an API request cannot do.
		 */
		async tokenExchangeCallback({ grantType, props, env }) {
			const current = props as GrantProps;

			if (grantType === "authorization_code") {
				return { accessTokenTTL: ACCESS_TOKEN_TTL, refreshTokenTTL: REFRESH_TOKEN_TTL };
			}

			// No refresh token means GitHub issued a token that never expires
			// (the app has expiring user tokens turned off). `expiresAt` is then
			// only a placeholder, and "renewing" would spend nothing but would
			// fail with `bad_refresh_token` and revoke a working grant.
			if (!current.user.refreshToken) {
				return { accessTokenTTL: ACCESS_TOKEN_TTL };
			}

			const now = Math.floor(Date.now() / 1000);
			if (current.user.expiresAt - now > REFRESH_SKEW_SECONDS) {
				return { accessTokenTTL: accessTokenTtlFor(current.user.expiresAt, now) };
			}

			try {
				// Concurrent refreshes of one grant share a single GitHub call;
				// see src/auth/refresh.ts.
				const renewed = await renewUserToken(env, current.user, { defer: waitUntil });
				return {
					newProps: { ...current, user: renewed },
					accessTokenTTL: accessTokenTtlFor(renewed.expiresAt, now),
				};
			} catch (error) {
				// A spent or revoked refresh token, with no concurrent refresh
				// holding its replacement, is terminal. Since 1.1, throwing
				// `invalid_grant` here also revokes the grant, and the client sends
				// the user back through consent.
				if (error instanceof ReauthorizationRequired) {
					throw new OAuthError("invalid_grant", { description: error.message });
				}
				// Never `invalid_grant`: the grant is fine, the client should retry.
				if (error instanceof RefreshInProgress) {
					throw new OAuthError("temporarily_unavailable", {
						description: error.message,
						statusCode: 503,
						headers: { "Retry-After": String(error.retryAfterSeconds) },
					});
				}
				throw error;
			}
		},
	});
	return provider;
}

export default {
	async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
		// Routes that need nothing from the OAuth provider are answered before
		// it is built, so a bad PUBLIC_URL (which makes building it throw)
		// cannot take the health check or webhook delivery down with it.
		const { pathname } = new URL(request.url);
		if (pathname === "/healthz") {
			return new Response("ok\n", { headers: { "Content-Type": "text/plain" } });
		}
		if (pathname === "/webhooks/github") {
			try {
				return await handleWebhook(request, env);
			} catch (error) {
				console.error("Webhook handling failed:", error);
				return problem(500, "The webhook could not be processed.");
			}
		}

		let oauth: OAuthProvider<AppEnv>;
		try {
			oauth = getProvider(env);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error("Could not start the OAuth provider:", message);
			// The detail can name a missing secret or echo a bad setting, so it
			// stays in the log and the caller, who may be anyone, learns nothing.
			return problem(500, "This server is misconfigured.");
		}
		return (oauth as any).fetch(request, env, ctx);
	},
};
