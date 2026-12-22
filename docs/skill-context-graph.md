# Skill context graph

0.3.0 adds a bounded file graph for Skills. A Skill entry body can point at
templates or guides that carry the real deliverable instructions. Trust Center
now follows those references and scans the referenced text too.

## What is followed

- Relative paths written in the Skill entry body, including Markdown links and
  code spans, such as `` `templates/report.md` ``.
- References from a referenced file, up to **2 levels** deep.
- Only files inside the Skill directory.
- At most **24 files**, **256 KiB per file**, and **512 KiB total**.

## What is skipped

- Absolute paths, `~`, remote URLs, and `file://` references.
- Paths that escape the Skill directory (`../...`).
- Symlinks, directories, binary files, oversized files, and unreadable files.
- Missing files.

Skipped references produce a `skill-reference-*` warning. They are not silently
treated as clean.

## Report shape

`skills.items[].files[]` contains only derived metadata:

```json
{
  "path": "templates/report.md",
  "bytes": 420,
  "tokens": 110,
  "sha256": "…",
  "findings": 0
}
```

Findings from a referenced file use `field: "file:templates/report.md"` and
line numbers relative to that file. Full file contents never reach the browser.

`skillDrift` is an in-memory snapshot comparison. It reports changed, added, and
removed Skills, and `changedFiles` / `addedFiles` / `removedFiles` for changed
Skills. Skill drift is not persisted; the optional profile baseline remains
MCP-only.
