/**
 * Renews a grant's GitHub user token at most once, however many refreshes of
 * that grant arrive at the same time.
 *
 * GitHub refresh tokens are single-use, and since workers-oauth-provider 1.1
 * a refresh that throws `invalid_grant` revokes the whole grant, including any
 * tokens a concurrent refresh has just issued. The provider takes no lock
 * around `tokenExchangeCallback`, so two refreshes of one grant (two requests
 * that both got a 401, or a retry after a lost response) used to end with one
 * of them spending the refresh token and the other revoking the grant.
 *
 * Now the first refresh claims a D1 row named after the refresh token it is
 * about to spend, calls GitHub, and leaves the new pair in that row, sealed
 * with a key derived from the spent refresh token. Any other refresh holding
 * the same token finds the row, waits for the pair and returns it, so every
 * racer agrees on one pair and nobody revokes anything. The row outlives the
 * race by about an hour and a half, which also covers a client retrying a refresh
 * whose response it lost, and lets a request still holding the old pair find
 * the new one (see `newerUserToken`).
 *
 * A refresh that takes over an abandoned claim cannot tell a dead grant from
 * one whose earlier claimer spent the token and saved the new pair into the
 * grant without recording it here. If its own GitHub call fails in any way,
 * whether GitHub says the token is spent, times out or answers with an error
 * page, it leaves the row marked "outcome unknown" for a while, and until the
 * mark lapses every refresh of that token is asked to retry rather than told
 * to reauthorise.
 *
 * A refresh that holds a fresh claim and finds GitHub unavailable (a 408, 429
 * or 5xx) knows the token was not spent, but calling again at once would only
 * add to the load. It keeps the row as a cooldown until GitHub's Retry-After
 * has passed, and every refresh of that token in the meantime is asked to
 * retry after the remaining wait, without calling GitHub.
 */

import { sealString, sha256Hex, unsealString } from "./crypto";
import { type AppEnv, required } from "../env";
import { GitHubUnavailable, type UserTokenSet, refreshUserToken } from "./user-oauth";

/** The wait suggested to a client when there is no better estimate. */
const DEFAULT_RETRY_AFTER_SECONDS = 5;

/**
 * How long an MCP access token lives. Deliberately far shorter than the eight
 * hours GitHub gives a user token; see src/index.ts. Defined here because the
 * handoff below must outlast it.
 */
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

/**
 * How long an upload link lives. Mirrors LINK_TTL_SECONDS in
 * src/uploads/links.ts, which imports this module; a test keeps them equal.
 */
export const UPLOAD_LINK_TTL_SECONDS = 15 * 60;

/**
 * How long a finished refresh's pair stays available to latecomers. Longer
 * than an MCP access token lives, because an access token issued before the
 * refresh carries the old GitHub pair for its whole life, and `newerUserToken`
 * looks here to swap it for the new one when GitHub rejects the old. An upload
 * link made from such an access token just before it expires carries the old
 * pair for the link's life on top, so that is added too.
 */
export const HANDOFF_TTL_MS = (ACCESS_TOKEN_TTL_SECONDS + UPLOAD_LINK_TTL_SECONDS + 10 * 60) * 1000;

/** A claim older than this with no pair is treated as abandoned. */
const CLAIM_TIMEOUT_MS = 30 * 1000;

/**
 * The longest a claimer waits for GitHub. Well under `CLAIM_TIMEOUT_MS`, so a
 * claimer can never still be spending the refresh token when somebody else
 * takes its claim over.
 */
const GITHUB_TIMEOUT_MS = 15 * 1000;

/**
 * How long a token whose outcome is unknown (see `hold`) keeps
 * every refresh of it waiting. Long enough to outlast KV serving a grant's old
 * props in another colo (up to about a minute) plus a client's retries, short
 * enough that a token that really is dead is reported soon after.
 */
const OUTCOME_UNKNOWN_TTL_MS = 2 * 60 * 1000;

/** How many spent tokens are followed when a pair has itself been refreshed. */
const MAX_HOPS = 5;

/**
 * Pairs are sealed under `HandoffRef.key`, a one-way digest of the spent
 * refresh token, rather than the token itself, so that an upload link can
 * carry the means to open a handoff without carrying a refresh token. Rows
 * sealed under the token itself (v1) are still opened while they live.
 */
const SEAL_INFO = "github-issues-mcp token refresh handoff v2";
const LEGACY_SEAL_INFO = "github-issues-mcp token refresh handoff v1";

/**
 * Where a refresh of one refresh token leaves its pair, and the key to open
 * it. Both are one-way digests of the refresh token: holding them reveals
 * nothing but the pair a refresh has already left, and only while it lasts.
 */
export interface HandoffRef {
	id: string;
	key: string;
}

export async function handoffRef(refreshToken: string): Promise<HandoffRef> {
	return {
		id: await rowId(refreshToken),
		key: await sha256Hex(`github-issues-mcp handoff key ${refreshToken}`),
	};
}

export interface RenewOptions {
	/** How long to wait for a concurrent refresh to finish. */
	waitMs?: number;
	/** How often to look while waiting. */
	pollMs?: number;
	/** How long the GitHub token request may take before it is abandoned. */
	githubTimeoutMs?: number;
	/**
	 * Runs housekeeping off the critical path, e.g. `waitUntil` from
	 * `cloudflare:workers`. Without it the housekeeping is awaited.
	 */
	defer?: (promise: Promise<unknown>) => void;
}

export class RefreshInProgress extends Error {
	/** How long the client should wait before retrying; sent as Retry-After. */
	readonly retryAfterSeconds: number;

	constructor(retryAfterSeconds = DEFAULT_RETRY_AFTER_SECONDS) {
		super("Another refresh of this connection is still in progress. Try again shortly.");
		this.name = "RefreshInProgress";
		this.retryAfterSeconds = retryAfterSeconds;
	}
}

/**
 * Returns a fresh token pair for a grant whose current pair is `current`.
 * Throws `ReauthorizationRequired` only when the refresh token is spent and no
 * concurrent refresh produced a replacement, which is the one case where the
 * grant really is dead.
 */
export async function renewUserToken(
	env: AppEnv,
	current: UserTokenSet,
	options: RenewOptions = {},
): Promise<UserTokenSet> {
	const { waitMs = 8000, pollMs = 150, githubTimeoutMs = GITHUB_TIMEOUT_MS, defer } = options;
	const refreshToken = current.refreshToken;
	if (!refreshToken) {
		// Nothing to race over: GitHub issued no refresh token, so this fails
		// the same way it always did.
		return refreshUserToken(env, refreshToken);
	}

	const id = await rowId(refreshToken);
	const swept = sweep(env).catch(() => undefined);
	if (defer) {
		defer(swept);
	} else {
		await swept;
	}

	// A second pass covers a claimer that failed and released its claim: this
	// refresh then tries GitHub itself.
	for (let attempt = 0; attempt < 2; attempt++) {
		const claimed = await claim(env, id);
		if (claimed) {
			return refreshAsClaimer(env, id, refreshToken, claimed === "takeover", githubTimeoutMs);
		}

		const deadline = Date.now() + waitMs;
		let released = false;
		while (!released) {
			const row = await env.DB.prepare(
				`SELECT sealed_tokens, claimed_at, expires_at, outcome_unknown, cooldown
				 FROM token_refreshes WHERE id = ?1`,
			)
				.bind(id)
				.first<{
					sealed_tokens: string | null;
					claimed_at: number;
					expires_at: number;
					outcome_unknown: number;
					cooldown: number;
				}>();

			if (!row) {
				released = true;
				break;
			}
			if (row.outcome_unknown) {
				if (Date.now() < row.expires_at) {
					throw new RefreshInProgress();
				}
				// The mark has lapsed: claim() replaces it with a fresh claim.
				released = true;
				break;
			}
			if (row.cooldown) {
				const remainingMs = row.expires_at - Date.now();
				if (remainingMs > 0) {
					// GitHub asked for a pause; wait it out without calling.
					throw new RefreshInProgress(Math.ceil(remainingMs / 1000));
				}
				// The cooldown is over: claim() replaces it with a fresh claim.
				released = true;
				break;
			}
			if (row.sealed_tokens) {
				const pair = await open(
					env,
					await handoffRef(refreshToken),
					row.sealed_tokens,
					refreshToken,
				);
				if (pair) {
					return latest(env, pair);
				}
				// Sealed under another GITHUB_CLIENT_SECRET, or damaged: unusable.
				await env.DB.prepare(`DELETE FROM token_refreshes WHERE id = ?1`).bind(id).run();
				released = true;
				break;
			}
			if (Date.now() - row.claimed_at >= CLAIM_TIMEOUT_MS) {
				// claim() takes over an abandoned claim on the next pass.
				released = true;
				break;
			}
			if (Date.now() >= deadline) {
				throw new RefreshInProgress();
			}
			await sleep(pollMs);
		}
	}
	throw new RefreshInProgress();
}

/**
 * The newest pair a finished refresh has left for `current`, if it differs
 * from `current`. Read-only: it never calls GitHub and never spends a refresh
 * token, so an API request may use it when GitHub rejects the user token it
 * holds. That happens when another session sharing the grant has refreshed
 * the GitHub token since this request's MCP access token was issued, because
 * each access token carries its own copy of the grant's props.
 */
export async function newerUserToken(
	env: AppEnv,
	current: UserTokenSet,
): Promise<UserTokenSet | undefined> {
	if (!current.refreshToken) {
		return undefined;
	}
	try {
		const newest = await latest(env, current);
		return newest !== current && newest.accessToken !== current.accessToken
			? newest
			: undefined;
	} catch (error) {
		console.error("Could not look up a newer user token:", error);
		return undefined;
	}
}

/**
 * Like `newerUserToken`, for a holder of a `HandoffRef` but not the refresh
 * token itself: an upload link. Read-only, and never calls GitHub.
 */
export async function handedOffUserToken(
	env: AppEnv,
	ref: HandoffRef,
): Promise<UserTokenSet | undefined> {
	try {
		const row = await env.DB.prepare(`SELECT sealed_tokens FROM token_refreshes WHERE id = ?1`)
			.bind(ref.id)
			.first<{ sealed_tokens: string | null }>();
		const pair = row?.sealed_tokens ? await open(env, ref, row.sealed_tokens) : undefined;
		return pair ? await latest(env, pair) : undefined;
	} catch (error) {
		console.error("Could not look up a handed-off user token:", error);
		return undefined;
	}
}

async function refreshAsClaimer(
	env: AppEnv,
	id: string,
	refreshToken: string,
	tookOver: boolean,
	githubTimeoutMs: number,
): Promise<UserTokenSet> {
	let renewed: UserTokenSet;
	try {
		renewed = await refreshUserToken(env, refreshToken, AbortSignal.timeout(githubTimeoutMs));
	} catch (error) {
		// The claim this refresh took over may have been abandoned only in
		// appearance: its holder can have spent the token and failed to record
		// the pair, which is now in the grant. Whatever went wrong here, this
		// refresh learnt nothing that settles the token's fate, and releasing
		// the row would let the next refresh claim it afresh and treat a spent
		// token as a dead grant. So mark the outcome unknown, which makes this
		// refresh and every other one holding the token retry until the mark
		// lapses. If the token really is dead, a refresh after that reports it.
		const unavailable = error instanceof GitHubUnavailable ? error : undefined;
		if (tookOver) {
			// The mark lasts at least as long as GitHub asked us to wait, so
			// nobody calls it again sooner by claiming the row afresh.
			await hold(
				env,
				id,
				"outcome_unknown",
				Math.max(OUTCOME_UNKNOWN_TTL_MS, (unavailable?.retryAfterSeconds ?? 0) * 1000),
			);
			throw new RefreshInProgress(unavailable?.retryAfterSeconds);
		}
		// GitHub is up but not answering, and this refresh holds a fresh claim,
		// so the token is certainly unspent. Rather than releasing the claim,
		// which would let every retry call GitHub again at once, keep the row
		// as a cooldown until GitHub's Retry-After has passed.
		if (unavailable) {
			await hold(env, id, "cooldown", unavailable.retryAfterSeconds * 1000);
			throw new RefreshInProgress(unavailable.retryAfterSeconds);
		}
		// Release the claim so anyone waiting stops waiting.
		await env.DB.prepare(`DELETE FROM token_refreshes WHERE id = ?1 AND sealed_tokens IS NULL`)
			.bind(id)
			.run()
			.catch(() => undefined);
		// GitHub being slow or unreachable is temporary: the refresh token was
		// not spent, so the client should retry rather than see a 500. There
		// is no answer to take a Retry-After from, so the next refresh may try
		// straight away.
		if (isTransient(error)) {
			throw new RefreshInProgress();
		}
		throw error;
	}

	let sealed: string;
	try {
		sealed = await sealString(
			required(env, "GITHUB_CLIENT_SECRET"),
			(await handoffRef(refreshToken)).key,
			SEAL_INFO,
			JSON.stringify(renewed),
		);
	} catch (error) {
		console.error("Could not seal a refreshed token pair:", error);
		return renewed;
	}
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			await env.DB.prepare(
				`UPDATE token_refreshes SET sealed_tokens = ?2, expires_at = ?3 WHERE id = ?1`,
			)
				.bind(id, sealed, Date.now() + HANDOFF_TTL_MS)
				.run();
			break;
		} catch (error) {
			// The pair is good and this refresh returns it; only a concurrent
			// one loses out, and it is told to retry rather than reauthorise.
			if (attempt === 2) {
				console.error("Could not record a refreshed token pair:", error);
			}
		}
	}
	return renewed;
}

/**
 * Keeps the claim's row, flagged, for `ttlMs` from now: `outcome_unknown` when
 * the token may have been spent by an earlier claimer (see the file comment),
 * `cooldown` when it certainly was not but GitHub asked for a pause. While
 * either flag is live every refresh of the token is asked to retry. If the
 * write fails the row is released instead, which is no worse than before the
 * flags existed.
 */
async function hold(
	env: AppEnv,
	id: string,
	flag: "outcome_unknown" | "cooldown",
	ttlMs: number,
): Promise<void> {
	try {
		await env.DB.prepare(
			`UPDATE token_refreshes SET ${flag} = 1, expires_at = ?2
			 WHERE id = ?1 AND sealed_tokens IS NULL`,
		)
			.bind(id, Date.now() + ttlMs)
			.run();
	} catch (error) {
		console.error(`Could not mark a refresh's row (${flag}):`, error);
		await env.DB.prepare(`DELETE FROM token_refreshes WHERE id = ?1 AND sealed_tokens IS NULL`)
			.bind(id)
			.run()
			.catch(() => undefined);
	}
}

/**
 * A failure that says nothing about the refresh token: the request to GitHub
 * timed out, was aborted, never got an answer (`fetch` rejects with a
 * `TypeError` when the connection fails), or got no usable OAuth answer.
 */
function isTransient(error: unknown): boolean {
	if (error instanceof TypeError || error instanceof GitHubUnavailable) {
		return true;
	}
	const name = (error as { name?: unknown } | null)?.name;
	return name === "TimeoutError" || name === "AbortError";
}

/**
 * Takes the row for `id`: inserts it, replaces an "outcome unknown" mark or a
 * cooldown that has lapsed, or takes over a claim whose holder has gone quiet without leaving
 * a pair. Truthy when this refresh should call GitHub, and `"takeover"` when
 * someone else may have spent the token first.
 */
async function claim(env: AppEnv, id: string): Promise<"fresh" | "takeover" | false> {
	const now = Date.now();
	const inserted = await env.DB.prepare(
		`INSERT INTO token_refreshes (id, sealed_tokens, claimed_at, expires_at)
		 VALUES (?1, NULL, ?2, ?3)
		 ON CONFLICT(id) DO NOTHING`,
	)
		.bind(id, now, now + HANDOFF_TTL_MS)
		.run();
	if (inserted.meta.changes === 1) {
		return "fresh";
	}
	// A lapsed mark has given any pair it was protecting time to reach the
	// grant, so a spent token now really does mean a dead grant. A lapsed
	// cooldown protected nothing but GitHub, and is simply over.
	const replaced = await env.DB.prepare(
		`UPDATE token_refreshes
		 SET outcome_unknown = 0, cooldown = 0, claimed_at = ?2, expires_at = ?3
		 WHERE id = ?1 AND (outcome_unknown = 1 OR cooldown = 1) AND expires_at <= ?2`,
	)
		.bind(id, now, now + HANDOFF_TTL_MS)
		.run();
	if (replaced.meta.changes === 1) {
		return "fresh";
	}
	const takenOver = await env.DB.prepare(
		`UPDATE token_refreshes SET claimed_at = ?2, expires_at = ?3
		 WHERE id = ?1 AND sealed_tokens IS NULL AND outcome_unknown = 0 AND cooldown = 0
		   AND claimed_at <= ?4`,
	)
		.bind(id, now, now + HANDOFF_TTL_MS, now - CLAIM_TIMEOUT_MS)
		.run();
	return takenOver.meta.changes === 1 ? "takeover" : false;
}

/**
 * A pair handed over may itself have been refreshed since, which spent its
 * refresh token too; follow those handoffs to the newest pair.
 */
async function latest(env: AppEnv, pair: UserTokenSet): Promise<UserTokenSet> {
	let newest = pair;
	for (let hop = 0; hop < MAX_HOPS && newest.refreshToken; hop++) {
		const ref = await handoffRef(newest.refreshToken);
		const row = await env.DB.prepare(`SELECT sealed_tokens FROM token_refreshes WHERE id = ?1`)
			.bind(ref.id)
			.first<{ sealed_tokens: string | null }>();
		const next = row?.sealed_tokens
			? await open(env, ref, row.sealed_tokens, newest.refreshToken)
			: undefined;
		if (!next) {
			break;
		}
		newest = next;
	}
	return newest;
}

/**
 * Opens a handoff. `refreshToken`, when the caller holds it, also opens a row
 * sealed under the token itself by a Worker from before `HandoffRef.key`.
 */
async function open(
	env: AppEnv,
	ref: HandoffRef,
	sealed: string,
	refreshToken?: string,
): Promise<UserTokenSet | undefined> {
	const secret = required(env, "GITHUB_CLIENT_SECRET");
	const attempts: Array<[string, string]> = [[ref.key, SEAL_INFO]];
	if (refreshToken) {
		attempts.push([refreshToken, LEGACY_SEAL_INFO]);
	}
	for (const [material, info] of attempts) {
		try {
			const pair = JSON.parse(
				await unsealString(secret, material, info, sealed),
			) as UserTokenSet;
			if (typeof pair?.accessToken === "string") {
				return pair;
			}
		} catch {
			// Wrong key for this row; try the next.
		}
	}
	return undefined;
}

function rowId(refreshToken: string): Promise<string> {
	// Prefixed so the id is never the bare hash of a token used elsewhere.
	return sha256Hex(`github-issues-mcp refresh ${refreshToken}`);
}

function sweep(env: AppEnv): Promise<unknown> {
	return env.DB.prepare(`DELETE FROM token_refreshes WHERE expires_at <= ?1`)
		.bind(Date.now())
		.run();
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
