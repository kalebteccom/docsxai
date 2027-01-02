# @docsxai/plugin-gitbook

docsxai **publisher plugin** for GitBook. Registers `gitbook:push`, which takes the engine's ADF projection (`docsxai export adf` / `projectDocPackToAdf`), renders each document to markdown and publishes one page per document in a GitBook space, with its screenshots sent as GitBook files and shown inline. A second push of unchanged content performs zero writes and opens no change request.

The engine emits projections only and performs no wiki egress. This plugin is the GitBook egress path. Its manifest declares exactly one capability, `egress:api.gitbook.com`, which the workspace's `plugin_capabilities` has to opt into. All HTTP uses the built-in `fetch`.

> **Experimental.** `@docsxai/plugin-gitbook` publishes to npm on the `next` tag. Install it with `npm i -D @docsxai/plugin-gitbook@next`, or build it from a checkout (`pnpm -r build`) and wire it by path: `{ "path": "<checkout>/packages/plugin-gitbook" }` (relative paths resolve from the workspace directory).

## Wiring

`.docsxai.json`:

```json
{
  "plugins": [{ "path": "<checkout>/packages/plugin-gitbook" }],
  "plugin_capabilities": ["egress:api.gitbook.com"]
}
```

The token comes from the environment, never from config or the repo. The publisher reads the variable named in `secretsEnv.token` (default `GITBOOK_TOKEN`) and sends it as `Authorization: Bearer <token>`. Use a GitBook API token (personal access token) of a user who can edit and merge in the target space. The token is masked as `<GITBOOK_TOKEN>` in every error and log line, including when GitBook echoes it back in an error body.

## Publish config

Passed as the publisher's `config`:

| Key                | Required | Meaning                                                                                     |
| ------------------ | -------- | ------------------------------------------------------------------------------------------- |
| `space_id`         | yes      | Id of the GitBook space the pages go into.                                                  |
| `base_url`         | no       | `https://api.gitbook.com/v1`, the only value accepted. See the allowlist below.             |
| `parent_page_id`   | no       | Page the new pages are created under. Without it they sit at the top level of the space.    |
| `title_prefix`     | no       | Prepended to every page title, e.g. `"[Docs] "`.                                            |
| `force`            | no       | `true` writes every page and screenshot even when the manifest says it is unchanged.        |
| `manifest_page_id` | no       | Id of the manifest page. Picks one when two pages carry the manifest title.                 |
| `project`          | no       | Name of the project this target belongs to, 1 to 100 characters. See "One target per pack". |

`base_url` is pinned: `https` on `api.gitbook.com`, default port, path `/v1`, no credentials, query or fragment. Anything else fails before the first request, so the token cannot be sent to another host through config. Plain `http` on a loopback host is accepted only through a constructor option of `createGitBookPublisher` that tests use against the fake server. Config cannot set it. Capabilities gate which plugins load and are a review signal, not a network sandbox.

## One target per pack

Give each doc pack its own space or `parent_page_id`. Two packs on one target share a manifest page, and sections with the same name overwrite each other. Set `project` to a name for the pack to have the plugin check it. The name is stored in the manifest (`docsxai/gitbook-manifest@1`, field `project`), and every push compares it exactly:

- The manifest names another project, or `project` is not set: the push is refused before any write, also with `force`. The message is `gitbook: this target belongs to project "<a>", set config.project to "<a>" or publish somewhere else`.
- The manifest names no project and `project` is set: the push writes the name into the manifest, even when no page changed. Do this from the pack that already publishes there, because the first name wins.
- Neither names one: nothing is checked.

To rename a project or hand a target over, edit the `project` value in the manifest page. A manifest whose `project` is not 1 to 100 characters on one line counts as unreadable and stops the push. A plugin version without this option ignores the field and drops it on its next manifest write.

## Design decisions

**The write route: a change request, then merge.** GitBook edits content through change requests (a draft copy of the space, like a branch). The plugin opens one (`POST /spaces/{id}/change-requests`), applies the page and screenshot changes to it with the batch endpoint (`POST /spaces/{id}/change-requests/{id}/content`, `insert_files`, `insert_page` and `update_page` changes, markdown documents), and merges it (`POST .../merge`). Two other routes exist. Git Sync needs a Git repository connected to the space and a push to it, which a GitBook API token cannot do. The organisation import (`POST /org/{id}/imports`, "Import content into a space from a website") reads a web source and offers AI enhancement, so it cannot carry markdown bytes. The batch endpoint is the one GitBook describes as the primary way to author content through the API. Each batch is atomic: one invalid change rejects the whole batch.

**One change request per push, opened only when something changed.** The plugin lists the space's pages and reads the manifest first. When every page's hash matches and the page still exists, it stops: no change request is opened and no write is made. Otherwise it applies one batch per changed page (the page's screenshots and the page itself), then one batch for the manifest page, then merges. A push that fails before the merge archives its change request (`PATCH` status `archived`), so nothing half-written goes live and the manifest never describes work that did not land. When the archive call fails too, the first error is the one the push reports.

**Markdown with the title in frontmatter.** Each document is rendered from the ADF projection with the same subset the engine reads (paragraphs, headings, lists, code, bold, emphasis, links). The title goes in YAML frontmatter and in the `title` field of the change. GitBook documents that frontmatter and a leading heading win over the `title` field, so there is one source. Text is escaped so GitBook syntax (`{% %}` tags, tables, HTML) cannot enter through step copy, links are kept only when http, https or mailto (the target is percent-encoded, so a parenthesis or space cannot end the link), headings, list items, titles and alt text stay on one line, and code is fenced with more backticks than it contains.

**Images as inline files.** `insert_files` takes inline bytes (`base64`, at most 1 MB) or a public `url` that GitBook fetches. The plugin sends bytes only, so it never needs a public URL for a screenshot and egress stays on `api.gitbook.com`. A page refers to a file in the same batch as `![alt](./<ref>)`, and GitBook resolves the reference to the file id when it applies the batch. A screenshot over 700,000 bytes (about 933,000 base64 characters, under the limit whichever way GitBook counts the megabyte) is left out: the push names it in the result's `warnings` and the page shows the caption `Screenshot not uploaded: <name>`. GitBook takes at most 20 files per `insert_files` change and 50 changes per batch, so a page's screenshots go in several changes of up to 20, all in the batch that writes the page. At most 4 MiB and 980 screenshots go with one page, the rest are left out the same way. A page whose markdown is over 1 MiB is refused with an error that names the section. The larger uploads GitBook supports go through `POST /orgs/{id}/storage/upload`, a signed URL on a storage host, which would need a second egress host. That route is not used.

**Idempotency through a manifest page.** GitBook pages carry no field for arbitrary data (`description` is public SEO text). So the plugin keeps one page titled `docsxai manifest` next to the pages it publishes. It is created `hidden`, `noIndex` and `noRobotsIndex`, so it is out of the navigation and search. A hidden page is still reachable by URL in a public space. Its body is a fenced `json` block (`docsxai/gitbook-manifest@1`) with, per section, the page id and the sha256 of what the plugin sent: the title, the slug the section asks for, parent, rendered markdown and the sha256 of every screenshot read. The manifest page is written in the same change request as the pages, so one merge lands both. Pages are found by id, so a renamed page keeps its identity. A page deleted in GitBook is noticed on the next push (the id is not in the space's page list) and created again, with a warning.

The manifest page is visible in the space's page tree. Deleting it makes the next push create every page again. A manifest page that does not parse as a docsxai manifest stops the push with an error, so a hand-edited state page never makes the plugin start over and duplicate every page. A single damaged entry is repaired and logged (at most 20 named, the rest counted): its page id is kept, so it costs one update. Two entries that name one page id keep the first and drop the later, which then gets a page of its own. A projection with two sections that map to one slug (`Login` and `login`, `a b` and `a_b`), a section whose slug is `docsxai-manifest`, or a page title equal to `docsxai manifest` is refused before any request.

## Layout

For `single` mode: one page with all flows and the images. For `page-tree` mode: a page for the overview and one per flow, all as siblings under `parent_page_id` (or the top level). The result's `pages[]` entries carry `section`, `id` (the page id), `url` (`urls.app` of the page, read from the page list after the merge, `https://app.gitbook.com/...` only) and `action` (`created`, `updated`, `unchanged`). Pages the plugin created earlier and the projection no longer contains are left in place. The slug of a page is its section name, lower-cased. GitBook rejects a slug that a sibling already has, and both pages and groups hold slugs (links hold none). When one next to the new page has the slug, the page gets the first free one of `checkout-2`, `checkout-3` and so on, and a slug another section of the same push asks for counts as taken. The manifest page follows the same rule. A slug is set on creation and not changed by an update, so URLs stay stable, and a suffix does not affect the content hash.

## Hardening

- Redirects are an error on every request, so the token never follows a `Location` header.
- Every request has a timeout that also covers reading the response body: 30 s for API calls, 120 s for a content batch and a merge.
- JSON responses are capped at 8 MiB and error bodies at 64 KiB, whether or not GitBook sends a `Content-Length`. A page list is capped at 20,000 pages and 32 levels.
- Attachment paths must resolve inside the workspace. The read refuses a symlink in the last component, a FIFO or any non-regular file, caps the bytes actually read at 4 MiB, and hashes the bytes it read, not the `sha256` the projection claims.
- File names are reduced to `[A-Za-z0-9._-]`, and an all-dot name (`.`, `..`) is an error.
- A page is updated only when GitBook lists it directly under the target (`parent_page_id`, or the top level of the space) and it is not the manifest page. A manifest entry that points anywhere else (the manifest is editable by anyone with edit rights on that page) is logged, ignored, and a new page is created. The foreign page is never written. A page moved elsewhere in the tree is therefore not tracked: the plugin creates a new one.
- Everything read from the manifest page is validated: ids, hashes and keys. A `__proto__` key lands in a prototype-less map.
- Ids from config and from GitBook responses must match `[A-Za-z0-9_-]{1,128}` before they reach a URL or a request body.

## API uncertainty

Checked against GitBook's published OpenAPI document (`https://api.gitbook.com/openapi.json`) and developer docs, not against a live GitBook account. A first live run should confirm these:

- The batch endpoint documents `compat=true` as today's default, with `compat=false` returning the touched pages. The plugin always sends `compat=false` and reads `changes[]` (`created_page`, `updated_page`, each with `page.id`). If GitBook flips the default or drops the parameter, the page id of a new page is not found and the push fails with an error that names the section.
- Whether GitBook keeps the frontmatter `title` as the page title and strips the block from the stored body, and whether a leading heading in the body is treated as a second title.
- Whether GitBook compares slugs by letter case. The plugin treats two slugs that differ only in case as the same.
- The `1 MB` cap on `insert_files` `base64`: counted on the encoded or the decoded bytes. The plugin stays under both readings. A screenshot that GitBook still refuses fails the push.
- Whether a re-sent screenshot with an existing file name makes a second file or replaces the first. The plugin sends a page's screenshots again whenever the page changes, so superseded files can pile up in the space.
- Whether `![alt](./<ref>)` resolves a reference that has no extension, and whether a ref can collide with an existing page path. Refs are `docsxai-img-<n>`.
- Whether the manifest page's fenced block survives GitBook's normalisation. The reader takes the first fenced block with any language tag and either line ending, but a transformation beyond that stops the push with "not a docsxai manifest".
- The page list (`GET /spaces/{id}/content/pages`) is assumed to be complete (no pagination), as the OpenAPI document shows no cursor. Group pages are read for their children, and only `document` pages are candidates.
- A merge that answers `conflicts` has still been applied, and cannot be archived. The push returns `ok: false` with a masked message, because the manifest in that change request already holds the new hashes. The plugin then opens a second change request that resets those entries to an empty hash, so the next push writes the pages again in place; if that reset fails or conflicts too, the message says to push again with `config.force`. A push does not run `POST .../update` first to sync the change request with newer live content, so a push that races a human edit can conflict.
- Rate limits are not documented, and 30 s and 120 s are the plugin's own timeouts. A 429 is retried after its `Retry-After` (at most 5 times, each wait capped at 30 s; 1 s doubling when the header is missing), on the reading that GitBook rejected the request unprocessed. After the last retry the push fails with the masked response, archives its change request and can be re-run. A create answer whose change request id is unusable archives that draft before the push fails.
- A custom domain or a site-level URL for a published page is not built. `url` is the `urls.app` link only.

## Tests

`pnpm test` (after `pnpm -r build`, because the runtime-load test resolves the built package through the engine's real `resolvePlugins`). The suite runs an in-process fake GitBook server on loopback, with no real network and no credentials. It asserts: a second push of the same pack performs zero writes and opens no change request; a changed page is updated in place with one change request; screenshots arrive byte for byte and are linked by file id; an oversized screenshot is named and left out; 21 screenshots of one page arrive in one batch; a slug a sibling has gets a suffix; a push for another `project` is refused before any write; the token never appears in logs, errors, results or stored pages; the capability declaration is exactly `["egress:api.gitbook.com"]`; the base URL allowlist; redirects on writes are refused; responses over the cap are refused; a failed batch archives the change request and leaves the space as it was; and attachment reads stay in the workspace.

## License

[Apache-2.0](../../LICENSE).
