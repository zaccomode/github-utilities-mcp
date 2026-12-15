-- A second copy of a refreshed pair, for upload links; see src/auth/refresh.ts.
--
-- `sealed_tokens` is sealed under the spent refresh token, which an upload
-- link must not carry. This copy is sealed under a one-way digest of it
-- instead, which the link does carry. A separate column rather than a new
-- format for `sealed_tokens`, so that a Worker rolled back to a version
-- without it still reads every handoff, and never mistakes an unreadable one
-- for a dead grant.

ALTER TABLE token_refreshes ADD COLUMN link_sealed_tokens TEXT;
