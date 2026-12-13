# Prompt Cache — rules for code that calls the Claude API

Applies to any project code that sends requests to the Claude API
(`messages.create`, `client.messages.stream`, `POST /v1/messages`, `cache_control`).
A broken cache prefix costs money on every turn and shows up only as a weekly
"prompt-cache hit rate dropped" mail from Anthropic (#1350).

## Why the cache breaks

The cache matches the request prefix in order: `tools` → `system` → earlier
`messages`. One changed byte anywhere in that prefix starts a new cache entry, and
everything after it is billed as fresh input.

The case behind this page: a consumer project keyed its conversation sessions by
model only. Live turns carried tools and one system prompt, automated turns carried
none, so every switch between them threw the session and its cache away. The
plugin's own API calls stayed at a 93 % hit rate that week: the request shape of
one project was the whole regression.

## Rules

1. **Byte-identical prefix within one conversation.** `tools`, `system` and the
   earlier `messages` never change between turns. Per-turn data (the time,
   retrieved memories, nonces, request ids) goes into the NEW user message, never
   into `system`.
2. **One conversation per request kind.** Requests with and without tools, or
   with another system prompt, never share a conversation object. Key sessions by
   `(model, prompt kind)`, never by model alone.
3. **Static tool schemas.** No timestamps or generated ids in a tool definition,
   and a fixed order (sort them once; never build the list from a `Set` or an
   unordered map).
4. **Prove it with two turns.** A change to the request shape ships with a test
   that sends two turns of one conversation and asserts
   `usage.cache_read_input_tokens > 0` on the second.
5. **The breakpoint sits on the last stable block.** `cache_control` goes on the
   last block that stays the same across turns (end of `system`, or the last
   earlier message), not on the new user message.

## Reading a "hit rate dropped" mail

The mail is a regression report, not noise:

1. Compare with the plugin's own API usage log first
   (`~/.claude/api-credit-usage.jsonl`): a steady own rate rules the plugin out.
2. Then look for request-shape changes in the projects shipped that week: a new
   request kind on an existing conversation, a timestamp in `system`, a reordered
   tool list.

## In review

A diff that adds a second request kind to a cached conversation, or puts per-turn
data into `system` or `tools`, is a finding: name the cache breaker and propose
keying by `(model, prompt kind)` with the two-turn cache-read test, before the
ship. The hook `post.api.cache` puts these rules in context the first time an
edit touches Claude API calls.
