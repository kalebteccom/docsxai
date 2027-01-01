// Run history and pull request comments are read by people without access to the server. This takes
// server paths out of the text that goes there: the temp workspace becomes `[workspace]` and any
// other absolute path `[path]`. URLs and relative paths stay.
//
// Best effort: a path with spaces is only found whole when it is in quotes, and text that merely
// looks like a path (an app route such as `/settings`) is replaced too.

import * as fs from "node:fs";

/** What starts an absolute path: a `file://` URL, a UNC share, a drive letter or a POSIX `/segment`, but no HTTP route. */
const START =
  "file:\\/\\/|\\\\\\\\[\\w.$-]|[A-Za-z]:[\\\\/]|(?<!(?:GET|POST|PUT|PATCH|DELETE|HEAD) )(?:(?<!:)\\/)?\\/(?=[\\w.~@%+-])";
const QUOTED = new RegExp(`(["'\`])(?:${START}).*?\\1`, "g");
/** The `]` keeps the rest of a path below `[workspace]`. */
const BARE = new RegExp(`(?<![\\w/\\\\.\\]-])(?:${START})[^\\s"'\`<>|*?;)]*`, "g");

/** A function that hides server paths for a run whose temp workspace is `workspaceDir`. */
export function serverPathHider(workspaceDir: string): (text: string) => string {
  const real = fs.realpathSync(workspaceDir);
  return (text) =>
    text
      .replaceAll(real, "[workspace]")
      .replaceAll(workspaceDir, "[workspace]")
      .replace(QUOTED, "$1[path]$1")
      .replace(BARE, "[path]");
}
