---
name: Kaizen
description: GitHub's pull request page, re-centred on the review round.
colors:
  ink: "#1f2328"
  ink-muted: "#59636e"
  canvas: "#ffffff"
  canvas-muted: "#f6f8fa"
  border: "#d1d9e0"
  accent: "#0969da"
  accent-wash: "#ddf4ff"
  merge-green: "#1f883d"
  success-ink: "#1a7f37"
  danger-ink: "#d1242f"
  attention-ink: "#9a6700"
  attention-wash: "#fff8c5"
  done-purple: "#8250df"
  tab-coral: "#fd8c73"
  diff-add-line: "#dafbe1"
  diff-add-num: "#aceebb"
  diff-del-line: "#ffebe9"
  diff-del-num: "#ffcecb"
  diff-hunk-line: "#ddf4ff"
  diff-hunk-num: "#b6e3ff"
typography:
  title-large:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Noto Sans, Helvetica, Arial, sans-serif"
    fontSize: "2rem"
    fontWeight: 400
    lineHeight: 1.5
  title-small:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Noto Sans, Helvetica, Arial, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.5
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Noto Sans, Helvetica, Arial, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Noto Sans, Helvetica, Arial, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1
  code:
    fontFamily: "ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.25rem
rounded:
  small: "3px"
  medium: "6px"
  full: "9999px"
spacing:
  "4": "4px"
  "8": "8px"
  "12": "12px"
  "16": "16px"
  "24": "24px"
  "32": "32px"
components:
  button-default:
    backgroundColor: "{colors.canvas-muted}"
    textColor: "{colors.ink}"
    rounded: "{rounded.medium}"
    height: "32px"
    padding: "0 12px"
  button-primary:
    backgroundColor: "{colors.merge-green}"
    textColor: "{colors.canvas}"
    rounded: "{rounded.medium}"
    height: "32px"
    padding: "0 12px"
  label:
    textColor: "{colors.ink-muted}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    height: "20px"
    padding: "0 6px"
  ref:
    backgroundColor: "{colors.accent-wash}"
    textColor: "{colors.accent}"
    rounded: "{rounded.medium}"
    padding: "2px 6px"
  round-badge:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.canvas}"
    rounded: "{rounded.full}"
    size: "32px"
  round-badge-pending:
    backgroundColor: "{colors.attention-wash}"
    textColor: "{colors.attention-ink}"
    rounded: "{rounded.full}"
    size: "32px"
---

# Design System: Kaizen

## Overview

**Creative North Star: "GitHub, one round at a time"**

Kaizen is GitHub's pull request page for one reviewer and their agents. Anyone who has reviewed a PR on github.com knows where everything is before noticing anything new: the header and breadcrumb, the title with its muted number, the state pill and branch refs, the underline tabs, the diff with its green and red gutters, the inline comment threads. That familiarity is binding (PRODUCT.md, Brand Commitments), not a starting point to drift from.

The one departure is structural: the **review round**. GitHub has no shape for "the comments I sent, what the agent did, what changed", so Kaizen draws that unit in GitHub's own timeline vocabulary and makes it the PR page's first tab. Everything else is Primer, played straight, at Linear's bar for speed and density.

Light theme only. Density is GitHub's: 14px body, 12px code at 20px rows, 32px controls.

**Key Characteristics:**
- Primer tokens and Octicons, used verbatim through `@primer/primitives` and `@primer/octicons-react`.
- The round timeline is the signature; nothing else is invented.
- Colour does state work only: green for the primary action and additions, red for removals and danger, attention-yellow for pending, blue for links, focus and finished rounds.

## Colors

GitHub's light palette, unaltered. The CSS custom properties from `@primer/primitives` are the source of truth; the hex values above are for portability and must not be redefined in app CSS.

### Primary
- **Accent Blue** (#0969da, `--fgColor-accent`, `--bgColor-accent-emphasis`): links, focus rings, branch refs, the add-comment button, finished round badges.
- **Merge Green** (#1f883d, `--button-primary-bgColor-rest`): the one primary action per screen ("Open pull request", "Send N pending to agent", "Add comment") and the Open state pill.

### Neutral
- **Ink** (#1f2328, `--fgColor-default`): body text, titles.
- **Muted Ink** (#59636e, `--fgColor-muted`): metadata, timestamps, timeline text, line numbers.
- **Canvas** (#ffffff, `--bgColor-default`): page and content surfaces.
- **Muted Canvas** (#f6f8fa, `--bgColor-muted`): app header, box headers, comment headers, file headers.
- **Border** (#d1d9e0, `--borderColor-default`): every 1px container border.

### State
- **Attention** (#9a6700 on #fff8c5): pending comments and the pending round.
- **Danger** (#d1242f): removals, failed runs, delete.
- **Success** (#1a7f37): additions, finished runs.
- **Tab Coral** (#fd8c73, `--underlineNav-borderColor-active`): the selected tab's underline, nowhere else.
- **Diff** (`--diffBlob-*`): addition, deletion and hunk rows use GitHub's diff tokens, with the darker tint on the line-number gutter.

### Named Rules
**The No New Hex Rule.** App CSS references Primer variables only. A colour Primer does not have is a colour Kaizen does not need.

## Typography

**Body Font:** Primer's system stack (`--fontStack-sansSerif`). It renders the platform sans (San Francisco on macOS): the stack names Mona Sans VF first, but Kaizen loads no webfont, so Mona Sans appears only where it is installed locally.
**Mono Font:** `--fontStack-monospace` (ui-monospace, SF Mono, Menlo)

**Character:** one workhorse sans for everything, mono only for code, paths, SHAs and branch refs.

### Hierarchy
- **Title large** (400, 2rem, 1.5): the PR title, with the number in muted light weight. 1.25rem under 768px.
- **Title small** (600, 1rem, 1.5): round headings, empty-state headings.
- **Body** (400, 0.875rem, 1.5): everything else, including comment bodies.
- **Label** (500, 0.75rem): labels, counters, file headers, timeline step logs.
- **Code** (400, 0.75rem, 20px rows): diffs. Inline code sits at 85% on a neutral wash, as on GitHub.

### Named Rules
**The Mono Means Code Rule.** Monospace marks code, paths, SHAs and refs. It is never a "technical" costume for UI text.

## Layout

A single 1280px column with 32px side padding (16px under 768px), under a full-width muted header. The PR page stacks title, meta, an optional setup flash, the underline tab row with the primary action at its right edge, then the tab content. The Rounds tab caps its timeline at 920px so comment boxes keep a readable measure; Files changed uses the full column, like GitHub. Spacing follows Primer's 4px base: 8px inside groups, 16px between blocks, 24px between sections.

Under 768px the primary action moves above the tabs at full width, the title row stacks, and diffs stop wrapping and scroll sideways inside their file box, as on GitHub.

## Elevation & Depth

Flat. Depth comes from 1px borders and the muted canvas, never from shadows. The only shadows are Primer's own button and inset shadows (`--button-default-shadow-resting`, `--shadow-inset`), which read as pressable edges rather than elevation, `--shadow-floating-small` on toasts and menus, and `--shadow-floating-large` on the description dialog, the only layers that float over the page.

## Shapes

6px radius (`--borderRadius-medium`) on every box, button, input and comment; full pills for labels, counters, state pills and badges; circles for timeline and round badges. 1px borders everywhere; the timeline rail is the one 2px line.

## Components

### Buttons
- **Shape:** 6px radius, 32px tall (28px for `btn-sm`), 12px inline padding, 500 weight.
- **Default:** muted canvas with a 1px border; hover and active step through `--button-default-bgColor-*`.
- **Primary:** merge green, white text. One per screen.
- **Invisible:** no border or fill until hover; used for collapse chevrons and delete.
- **Action menu:** an invisible square `kebab-horizontal` button opens a popover menu under its right edge: 12px radius on the overlay canvas, 32px items with a muted leading Octicon. It holds rare actions that would otherwise crowd a header, such as Archive on the PR page.
- **Danger:** default button with danger text that fills red on hover; Discard only, behind an inline confirm.
- **Disabled:** Primer's disabled tokens plus a `title` that says why ("Add comments in Files changed first").

### Description
- A small default button with the `book` Octicon and "Description", at the right end of the PR's meta row, just before the action menu; hidden when the description is blank. It opens the description in a modal `<dialog>`, as GitHub shows a README: a header with `book`, "Description" and a close button over a 1px border, the Markdown in 32px padding, at most 960px wide, scrolling inside. Escape or a click on the backdrop closes it.

### Labels, counters and state
- **Label:** 20px pill, 1px border, 12px medium. Variants: attention (Pending, Not pushed), success (Done, Pushed), danger (Failed, Important finding), accent (Running), done (Pre-existing finding), neutral (Discarded, Nit).
- **Counter:** 20px pill on `--bgColor-neutral-muted`, beside tab names.
- **State pill:** 32px, filled, white text with the Octicon: Open green, Draft grey, Merged purple, Closed red.

### Containers
- **Box:** 1px border, 6px radius, muted 16px header, rows separated by muted borders; rows tint on hover.
- **Flash:** full 1px border with a tinted fill and a leading Octicon. Attention for setup steps that need input, danger for a load failure that leaves nothing else to show.
- **Toast:** the failure of an action, a warning that arrives after the page has rendered, or the success of an action on GitHub that moves to another page, never pushes content down. It floats bottom-centre on `--bgColor-emphasis` (danger: `--bgColor-danger-emphasis`, success: `--bgColor-success-emphasis`) with white text, a leading `alert` Octicon (success: `check-circle`) and a close button, at 12px radius. Up to 3 stack as a deck, the newest in front and the older ones peeking above it; hovering or focusing the deck fans them out and pauses them. Each closes itself after 6s (attention, success) or 8s (danger), and a message already shown is not repeated.

### Inputs
- **Style:** 32px, 1px control border, inset shadow, 6px radius. Textareas sit on the muted canvas and turn white on focus.
- **Focus:** accent border plus Primer's focus outline.

### Navigation
- **App header:** Kaizen mark (a French bulldog cut out of a 32px circle, after GitHub's Octocat mark), the two sections with their icons (Pull requests, Plans; the current one on a neutral fill), then behind a divider the breadcrumb of the open page: owner/repo / #number.
- **Mobile header:** the crumbs stay on one line; beside crumbs the sections show only their icons, and long crumbs truncate with an ellipsis.
- **Tabs:** GitHub underline nav: 48px items, a hover wash, a semibold label and a coral underline on the current tab, a counter on each.

### Slice terminal
While a slice is open in a terminal, the app header's right end holds a two-part switch, Slice and Terminal; Ctrl+` flips it. Terminal fills everything under the header, in the colours the terminal has in Rex, which are the one exception to the light theme and to Primer's palette. The switch's current part takes the terminal's colours too, with Show in Rex and Hand back beside it. Escape belongs to the program and closes nothing. The slice page shows what the program waits for as a strip in the same colours, which leads back in.

### Slice history
The right end of a slice's meta row says in a few words how the checks ended, or what the agent does now, cut with an ellipsis when long; beside it a small default button with the `history` Octicon opens the history under the header, folded by default. The history has one timeline entry per turn of the agent with its checks folded inside, one per reply, and one per visit to the terminal; visits that changed nothing merge into one. A failed check that stopped the slice shows its row and output under the header, and nothing for the ones that passed.

### Diff
GitHub's Files changed view: collapsible file boxes with a sticky muted header (chevron, +/− diffstat, path, status label), a hunk row in accent wash, two line-number gutters, and a `+`/`−` marker column. Hovering a row shows GitHub's blue add-comment button over the marker; clicking either gutter also opens the composer. Comment threads open inline under their line, capped at 760px.

### Round timeline (signature)
Each round is a 32px circular badge with the `iterations` Octicon (accent fill when finished, attention wash with an attention ring while pending), a "Round N" heading and a muted summary. Beneath it runs a 2px muted rail with 32px timeline badges in order: one comment item per review comment (file:line in the header), the agent item (status label, a collapsed "N steps" log behind a rotating chevron, the agent's summary as a comment box with Primer's highlighted-comment header in accent wash), then the commits item: "Agent added N commits", the start..end range linking to Files changed scoped to that round, an outcome label (Not pushed, Pushed, Discarded), one row per commit (`git-commit` Octicon, subject, short SHA), and on the latest unreviewed round the Approve & push and Discard buttons with the target branch ref. The pending round is always last and teaches the next step when empty.

## Do's and Don'ts

### Do:
- **Do** reach for a Primer variable and an Octicon before writing any new style or drawing any icon.
- **Do** keep exactly one primary (green) button per screen, and put the page's main action at the right of the tab row.
- **Do** mark pending, local-only or unpushed things with the attention label, so nothing that hasn't left the machine looks finished.
- **Do** give every disabled control a `title` that names what unblocks it.
- **Do** render backtick spans in comments and agent text as inline code.

### Don't:
- **Don't** invent chrome GitHub users would have to learn: no custom scrollbars, modals for inline tasks, or novel controls.
- **Don't** add a dark theme; the product is light only (PRODUCT.md).
- **Don't** use shadows for elevation, gradients, glass, or a bar down one side of a box.
- **Don't** use emoji or Unicode glyphs as icons; use Octicons at 16px.
- **Don't** put a kicker or eyebrow label above a heading.
