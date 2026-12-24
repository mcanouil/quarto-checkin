# Checkin Extension For Quarto

A trainer cannot see who is stuck during a workshop.
Checkin is being built to show where each participant is and who needs help, live and end-to-end encrypted, with no accounts and no attendance record.

It is not released.
Today it checks its options when a page is rendered, turns check lists into boxes that participants can tick, and gives participants a panel to join a session.
Before someone joins, their ticks stay in their own browser, and their name, progress and messages are not sent.
The page for the trainer is not built yet.

## Installation

```bash
quarto add mcanouil/quarto-checkin
```

This installs the extension under the `_extensions` directory.
If you use version control, commit that directory.

## Usage

[`example.qmd`](example.qmd) is a short document that you can copy.
The extension works with HTML pages in Quarto 1.8.26 or later.
It adds nothing to other formats, including Reveal.js slides, or to a page without `relay`.

Put a list in a `.checkin-list` div to give each item a box.

```markdown
::: {.checkin-list}

- Install Quarto.
- Render your first page.

:::
```

Items with the same text share one tick, also across the pages of a website.
In other formats, and without `relay`, the list stays a plain list.

## Licence

[MIT](https://github.com/mcanouil/quarto-checkin?tab=MIT-1-ov-file#readme).
