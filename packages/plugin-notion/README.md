# @docsxai/plugin-notion

docsxai **publisher plugin** for Notion. Registers `notion:push`, which takes the engine's ADF projection (`docsxai export adf` / `projectDocPackToAdf`), converts each document to Notion blocks and creates or rewrites one page per document, under a parent page or as rows of a database, with its screenshots uploaded through the Notion file upload API and attached as image blocks. A second push of unchanged content performs zero writes.

The engine emits projections only and performs no wiki egress. This plugin is the Notion egress path. Its manifest declares exactly one capability, `egress:api.notion.com`, which the workspace's `plugin_capabilities` has to opt into. All HTTP uses the built-in `fetch`.

> **Experimental.** `@docsxai/plugin-notion` publishes to npm on the `next` tag. Install it with `npm i -D @docsxai/plugin-notion@next`, or build it from a checkout (`pnpm -r build`) and wire it by path: `{ "path": "<checkout>/packages/plugin-notion" }` (relative paths resolve from the workspace directory).

## Wiring

`.docsxai.json`:

```json
{
  "plugins": [{ "path": "<checkout>/packages/plugin-notion" }],
  "plugin_capabilities": ["egress:api.notion.com"]
}
```

The token comes from the environment, never from config or the repo. The publisher reads the variable named in `secretsEnv.token` (default `NOTION_TOKEN`) and sends it as `Authorization: Bearer <token>`. It is an internal integration token (or an OAuth access token), and the integration has to be shared with the parent page or database in Notion (the page's Connections menu) with insert, update and read content capabilities. The token is masked as `<NOTION_TOKEN>` in every error and log line, including when Notion echoes it back in an error body.

## Publish config

Passed as the publisher's `config`:

| Key                | Required   | Meaning                                                                                                                        |
| ------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `parent_page_id`   | one of two | Id of the page the document pages are created under.                                                                           |
| `database_id`      | one of two | Id of the database the document pages are created in, one row each. Setting both is an error.                                  |
| `title_property`   | no         | Name of the database's title property, `Name` by default. Only read with `database_id`.                                        |
| `base_url`         | no         | `https://api.notion.com/v1`, the only value accepted. See the allowlist below.                                                 |
| `title_prefix`     | no         | Prepended to every page title, e.g. `"[Docs] "`.                                                                               |
| `force`            | no         | `true` rewrites every page even when the manifest says it is unchanged.                                                        |
| `manifest_page_id` | no         | Id of the manifest page. The plugin logs it after the first push, and passing it back skips the lookup that finds it by title. |
| `project`          | no         | Name of the project this target belongs to, 1 to 100 characters. See "One target per pack".                                    |

Ids are UUIDs, with or without dashes. `base_url` is pinned: `https` on `api.notion.com`, default port, path `/v1`, no credentials, query or fragment. Anything else fails before the first request, so the token cannot be sent to another host through config. Plain `http` on a loopback host is accepted only through a constructor option of `createNotionPublisher` that tests use against the fake server. Config cannot set it. Capabilities gate which plugins load and are a review signal, not a network sandbox.

## One target per pack

Give each doc pack its own parent page or database. Two packs on one target share a manifest page, and sections with the same name overwrite each other. Set `project` to a name for the pack to have the plugin check it. The name is stored in the manifest (`docsxai/notion-manifest@1`, field `project`), and every push compares it exactly:

- The manifest names another project, or `project` is not set: the push is refused before any write, also with `force`. The message is `notion: this target belongs to project "<a>", set config.project to "<a>" or publish somewhere else`.
- The manifest names no project and `project` is set: the push writes the name into the manifest, even when no page changed. Do this from the pack that already publishes there, because the first name wins.
- Neither names one: nothing is checked.

To rename a project or hand a target over, edit the `project` value in the manifest page. A manifest whose `project` is not 1 to 100 characters on one line counts as unreadable and stops the push. A plugin version without this option ignores the field and drops it on its next manifest write.

## Design decisions

**API version.** Every request sends `Notion-Version: 2022-06-28`. The current stable version is `2026-03-11`. Its documented breaking changes (`position` replaces `after` on append, `archived` becomes `in_trash`, `transcription` becomes `meeting_notes`) touch nothing this plugin calls, but `2025-09-03` removed `database_id` as a page parent in favour of `data_source_id`, and a page parent plus a database parent is what the config offers. Version `2022-06-28` accepts both and has the file upload API. The cost: a database with more than one data source is not reachable on this version. Moving to a newer version means resolving the database's data source id (`GET /v1/databases/{id}`) first, and it is not done yet.

**Page content as blocks.** The ADF projection becomes headings (`heading_1` to `heading_3`, deeper levels clamp to 3), paragraphs, bulleted and numbered list items, `code` blocks (language `plain text`) and image blocks. Bold, italic, inline code and links (kept only when http, https or mailto) become rich text annotations. Notion caps a rich text item at 2000 characters and an array at 100 items, so longer text is split, and past 100 items it continues in another block of the same type. Nested lists are not rendered: a list item keeps its first paragraph, as in the Guru and SharePoint plugins.

**Create, then rewrite in place.** A new document is `POST /pages` (title only), then its blocks are appended with `PATCH /blocks/{id}/children` in requests of at most 100 blocks and 400 KB. Notion has no call that replaces a page's children, so a changed document is `PATCH /pages/{id}` for the title, then every content block is deleted (`DELETE /blocks/{id}`, one call each) and the new blocks are appended. A page with many blocks therefore costs many deletes. The page id and URL stay the same.

**Nested pages stay.** A `child_page` or `child_database` block is somebody's nested page, so those are never deleted. Deleting a container (a toggle, column or callout) would take the pages inside along, so before the plugin deletes a block that Notion reports children for, it looks through those children, up to 8 levels and 200 listings per page written. A block that holds a page or database stays, with its text, above the new content, and the push logs a warning that names it. So does a block the search could not finish within those limits. Move the nested page out of the block and delete the block to get rid of the old text. The blocks the plugin writes have no children, so a page nobody added to costs no extra request.

**Images through the file upload API.** Each screenshot the page uses goes through `POST /file_uploads` (filename, `image/png`) and `POST /file_uploads/{id}/send` (multipart, field `file`), and the page gets an `image` block of type `file_upload` with the alt text as caption. The send URL is built from the validated upload id, not taken from the create response. An upload that no block uses expires an hour after it is made, so the plugin uploads a page's images right before it writes that page, and an unchanged page uploads nothing. The order is: upload, create the page or set its title, delete the old blocks, append the new ones. A refused upload therefore leaves the old page as it was, and no new page is created. Deletes run at about 3 a second, so clearing a page of several thousand blocks can outlast the hour. Notion then refuses the append, the page is marked to be redone, and the next push uploads again with little left to delete. Two screenshots on one page whose names reduce to the same file name (`x y.png` and `x-y.png`) are refused before any request. External URL blocks are not used (they would need image hosting outside Notion). The single-part upload takes files up to 20 MiB: a larger screenshot is published as a paragraph naming the file and its size, and the push logs a warning.

**Idempotency through a manifest page.** A page created through the API has no custom property to hold data (a page under a page has only a title), and a database property would have to exist in the schema first. So the plugin keeps one page titled `docsxai manifest` next to the pages it publishes, under the same parent page or in the same database. Its body is a note and code blocks holding compact JSON (`docsxai/notion-manifest@1`): per section the page id, the sha256 of what was written and the page URL. The hash covers the title, the parent and the blocks, with each image standing in as the sha256 of its bytes, so it does not depend on upload ids. On push:

- the manifest page is found (the children of the parent page, or one database query on the title property, or `manifest_page_id`) and read;
- a page whose hash equals the manifest entry is skipped, so an unchanged pack performs zero writes;
- a changed page is rewritten in place, a new one is created;
- the manifest page is rewritten last, and only when something was written: the new note and JSON are appended, then the old blocks are deleted.

A page whose write stopped after it was created or its title was set is recorded with an empty hash, so a push that fails midway redoes exactly that page, whatever the content hash says. A push that fails earlier, on an upload, leaves the page's entry as it was. A manifest write that stops halfway leaves the old manifest on the page, alone or with a part or all of the new one after it. The reader starts a new state at each note paragraph and uses the last state that is complete, with a warning when a later one is not. The next manifest write deletes the leftovers. When the old manifest is the one in use, pages the stopped push created are created again, and a pack that went back to its earlier content in the meantime counts as unchanged until `force: true` is set. Plugin versions that do not know about several states refuse such a page.

A manifest page with no JSON in it (emptied by hand, or left by a first push that stopped before the manifest was written) names no pages and no project. The push logs a warning and creates every page, so pages that already existed get a second copy. It then fills the same manifest page. With `project` set, the push stores that name and owns the target from then on, whichever project the page named before. Without it, the push goes through and the target stays without a project. A manifest page with other content and no complete docsxai manifest in it stops the push with an error, so a hand-edited state page never makes the plugin start over and duplicate every page. Two entries that name one page id keep the first and drop the later (logged like any invalid entry), which then gets a page of its own. A projection with two sections whose keys match when compared case-insensitively (`Login` and `login`), a section named `docsxai-manifest`, or a page title equal to `docsxai manifest` is refused before any request. A single damaged entry is repaired and logged (at most 20 named, the rest counted): a page entry keeps its page id and costs one rewrite.

The manifest page is visible next to the pages. Deleting it makes the next push create every page again, and a push that dies after creating the pages and before the manifest write leaves pages the next push cannot find. A page deleted by hand in Notion is not noticed until its content changes or `force: true` is set.

## Layout

For `single` mode: one page with all flows and the images. For `page-tree` mode: a page for the overview and one per flow, all siblings under the same parent (Notion pages the plugin creates are not nested under the overview page). The result's `pages[]` entries carry `section`, `id` (the page id), `url` (the page's Notion URL) and `action` (`created`, `updated`, `unchanged`). Pages the plugin created earlier and the projection no longer contains are left in place.

## Rate limits

Notion allows about 3 requests a second per connection. The client spaces requests 350 ms apart, and answers a 429 (rate limited) or a 529 (Notion is overloaded) by waiting for `Retry-After` seconds (or 1 s, doubling, when the header is missing), at most 30 s, then repeating the request, up to 5 retries. Notion documents both for a repeat of any request, writes included. After the fifth retry the push fails with the masked response and can be re-run, and the manifest keeps what was already written.

## Hardening

- Redirects are an error on every request, so the token never follows a `Location` header.
- Every request has a timeout that also covers reading the response body: 30 s for API calls, 120 s for a file upload.
- JSON responses are capped at 8 MiB and error bodies at 64 KiB, whether or not Notion sends a `Content-Length`. A listing follows at most 20 pages of 100 children.
- Attachment paths must resolve inside the workspace. The read refuses a symlink in the last component, a FIFO or any non-regular file, caps the bytes actually read at 21 MiB (the 20 MiB upload limit plus 1 MiB), and hashes the bytes it read, not the `sha256` the projection claims.
- File names are reduced to `[A-Za-z0-9._-]`, and an all-dot name (`.`, `..`) is an error.
- A page is rewritten only when Notion reports it directly under the configured parent, not in the trash, and not the manifest page. A manifest entry that points anywhere else (the manifest page is editable by anyone with edit rights on it) is logged, ignored, and a new page is created. The foreign page is never written.
- Everything read from the manifest page is validated: ids, hashes and URLs (page URLs must be https on `www.notion.so` or `notion.so`). A `__proto__` key lands in a prototype-less map.

## API uncertainty

Checked against the Notion developer docs, not against a live workspace. A first live run should confirm these:

- Whether Notion answers a 529 only for requests it did not process. Its docs say to retry one like a 429, for every method.
- Whether a file upload id can be used by more than one block. The plugin never reuses one: every page write uploads its images again.
- That the `Name` default title property and the `title` property key behave as documented for a database parent and a page parent.
- That the code blocks of the manifest page come back with their text unchanged (the reader concatenates their `plain_text`).
- Whether a deleted block that Notion has not yet dropped from a listing can make `clearChildren` re-delete it. The plugin remembers the ids it deleted and does not repeat them.
- Whether a page created under a parent page shows up in that page's child listing immediately. A push right after the first one that missed the manifest page would create a second one. Setting `manifest_page_id` removes the lookup.
- Databases with several data sources, and `Notion-Version` values from `2025-09-03` on, are not supported.

## Tests

`pnpm test` (after `pnpm -r build`, because the runtime-load test resolves the built package through the engine's real `resolvePlugins`). The suite runs an in-process fake Notion server on loopback, with no real network and no credentials. It asserts: a second push of the same pack performs zero writes; a changed page is rewritten in place with its writes counted; images arrive byte for byte through the upload API and are attached as image blocks; a screenshot over 20 MiB becomes a note; the token never appears in logs, errors, results or stored pages; the capability declaration is exactly `["egress:api.notion.com"]`; the base URL allowlist; redirects on writes are refused; a 429 or 529 is retried with its `Retry-After`, capped and bounded; a block that holds a nested page stays; a push for another `project` is refused before any write; responses over the cap are refused; attachment reads stay in the workspace; a refused upload leaves the old page in place; and a rewrite that stops later leaves a marker the next push finishes.

## License

[Apache-2.0](../../LICENSE).
