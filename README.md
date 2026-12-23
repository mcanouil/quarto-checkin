<!--
AGENT GUIDELINES:
This README is a landing page, not the documentation. Every option, worked
example, and limitation belongs on the website under docs/.

Required updates:
1. Replace %%placeholders%% with actual values.
2. Write a description that says what the extension does, in one sentence,
   starting from the reader's problem rather than the feature.
3. Finish the documentation sentence with what the website covers.
4. Say which output formats apply, and what happens in the others.

The usage syntax is not in this file. It belongs on docs/reference.qmd:
the filters entry, and the div or span syntax it acts on.

Keep this file to roughly 25 lines. Anything longer belongs on the website.
Do not link rendered example output: examples are rendered in CI as a check and
are not deployed.

When the README says what it must, delete this comment block and every
AGENT GUIDELINES line below it. The published README carries no agent text.
-->

# Checkin Extension For Quarto

A Quarto extension that shows a trainer where workshop participants are and who needs help, live and end-to-end encrypted, with no accounts and no attendance record.

## Installation

```bash
quarto add mcanouil/quarto-checkin
```

This will install the extension under the `_extensions` subdirectory.

If you are using version control, you will want to check in this directory.

## Documentation

AGENT GUIDELINES: finish the sentence below with what the website covers, as a list of noun phrases.

The full documentation lives at <https://m.canouil.dev/quarto-checkin/>: every option.

[`example.qmd`](example.qmd) is a short, standalone starting point you can copy.

AGENT GUIDELINES: say which output formats apply, and what happens in the others.

## Licence

[MIT](https://github.com/mcanouil/quarto-checkin?tab=MIT-1-ov-file#readme).
