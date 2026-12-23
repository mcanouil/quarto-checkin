# Checkin Extension For Quarto

A trainer cannot see who is stuck during a workshop.
Checkin is being built to show where each participant is and who needs help, live and end-to-end encrypted, with no accounts and no attendance record.

It is not released.
Today it only checks its options when a page is rendered, and adds them to the page.
Nothing is shown to participants and nothing is sent.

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

## Licence

[MIT](https://github.com/mcanouil/quarto-checkin?tab=MIT-1-ov-file#readme).
