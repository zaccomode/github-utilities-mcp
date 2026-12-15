/**
 * The two GitHub identities a request can act as, bound together.
 *
 * This is the seam that replaced threading a raw PAT through every tool handler.
 * A handler asks for `creds.user` or `creds.as(args.act_as)` and never sees a
 * token, an installation id, or the machinery behind either.
 */

import { installationTokenSource } from "../auth/installation";
import type { GrantProps } from "../auth/props";
import { newerUserToken } from "../auth/refresh";
import type { AppEnv } from "../env";
import type { Actor, TokenSource } from "./client";

export interface Credentials {
	readonly app: TokenSource;
	readonly user: TokenSource;
	as(actor: Actor): TokenSource;
	/**
	 * The refresh token paired with the user token `user` currently returns.
	 * Never spent by anything outside tokenExchangeCallback; an upload link
	 * keeps it only to find a pair a refresh elsewhere has left behind.
	 */
	userRefreshToken(): string;
}

export function createCredentials(
	env: AppEnv,
	props: GrantProps,
	appBotLogin: string,
): Credentials {
	// The installation id comes from the grant and nowhere else. This is the
	// structural half of tenant isolation: there is no code path by which a tool
	// argument could reach it.
	const app = installationTokenSource(
		env,
		props.installationId,
		`the GitHub App (${appBotLogin}) installed on ${props.accountLogin}`,
	);

	let userTokens = props.user;
	const user: TokenSource = {
		kind: "user",
		label: `your GitHub account (@${props.login})`,
		async token() {
			return userTokens.accessToken;
		},
		// Never refreshes: see the note on TokenSource.renew in ./client.ts.
		// Refreshing costs the refresh token, and an API request has nowhere to
		// write the replacement back to. But another session sharing this grant
		// may already have refreshed it, leaving the new pair behind, and this
		// request's MCP access token still carries the old one. Picking that
		// pair up spends nothing. It lasts only for this request, so each
		// request on a stale MCP token pays one rejected call and a D1 read
		// until the client refreshes, at most an hour.
		async renew() {
			const newer = await newerUserToken(env, userTokens);
			if (!newer) {
				return null;
			}
			userTokens = newer;
			return newer.accessToken;
		},
	};

	return {
		app,
		user,
		as(actor) {
			return actor === "app" ? app : user;
		},
		userRefreshToken() {
			return userTokens.refreshToken;
		},
	};
}
