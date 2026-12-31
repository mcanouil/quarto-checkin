# Changelog

## Unreleased

- fix: A wrong option that does not stop the render no longer makes Quarto 2 end with an error. Both versions of Quarto now show a warning and write the page. (#39)
- fix: When a setting stops the render, Quarto 2 now lists every problem. (#39)

## 0.3.0 (2026-12-30)

### New Features

- feat: Show only the icon of the check-in button on a narrow screen, so that it covers less of the page.

## 0.2.0 (2026-12-30)

### Bug Fixes

- fix: Open join and trainer links on a page without other scripts, so that no script of the course can read the key from the address, with Quarto 1 or Quarto 2.
- fix: Give a tag to two people whose names differ only by a character that shows nothing.
- fix: Stop any script that a web host adds to the opening page of a link, so that it cannot read the key.
- fix: Limit the tries to start a session to 10 a minute for each network address, so that nobody can guess the owner secret.
- fix: Refuse to send the owner secret from the relay check and the load run to an address without HTTPS.

## 0.1.0 (2026-12-29)

### New Features

- feat: Initial release.
