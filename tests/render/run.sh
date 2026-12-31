#!/usr/bin/env bash
# Renders each fixture and checks the exit status, the output file and the messages.
# Set `QUARTO2` to the path of a Quarto 2 binary to compare the configuration of its pages, too.
set -uo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
cp -R "${root}/_extensions" "${root}"/tests/render/*.{qmd,yml} "${work}/"
cd "${work}" || exit 1

failures=0
name=""
log=""
html=""

fail() {
	echo "FAIL ${name}: $1"
	failures=$((failures + 1))
}

# render <fixture> <expected exit status> [output extension]
render() {
	name="$1"
	html="${name}.${3:-html}"
	rm -f "${html}"
	log="$(quarto render "${name}.qmd" 2>&1)"
	local status=$?
	[[ "${status}" -eq "$2" ]] || fail "exit status ${status}, expected $2"
	if [[ "$2" -eq 0 ]]; then
		[[ -f "${html}" ]] || fail "no output written"
	else
		[[ ! -f "${html}" ]] || fail "HTML written"
	fi
}

says() { grep -qF -- "$1" <<<"${log}" || fail "output lacks: $1"; }
silent() { ! grep -qE '\(W\)|\(E\)|WARN|ERROR' <<<"${log}" || fail "output has a warning or an error"; }
page_has() { grep -qF -- "$1" "${html}" 2>/dev/null || fail "page lacks: $1"; }
page_lacks() { ! grep -qF -- "$1" "${html}" 2>/dev/null || fail "page has: $1"; }
# page_text <participant|trainer>: the keys of the interface text that the page holds.
# A participant page lacks each `trainer-` key that the filter does not list for the panel.
page_text() {
	local key panel
	panel="$(sed -n '/^local PANEL_TRAINER_TEXT = {$/,/^}$/s/.*\["\(.*\)"\] = true.*/\1/p' _extensions/checkin/checkin.lua)"
	[[ -n "${panel}" ]] || fail "no list of panel text in the filter"
	while read -r key; do
		if [[ "$1" == participant && "${key}" == trainer-* ]] && ! grep -qxF -- "${key}" <<<"${panel}"; then
			page_lacks "\"${key}\":"
		else
			page_has "\"${key}\":"
		fi
	done < <(sed -n 's/^checkin-\([a-z0-9-]*\):.*/\1/p' _extensions/checkin/_language.yml)
}
# has_opening_page <folder of the libraries>: the page that the links open is beside the script
# of the trainer page, which looks for it there.
has_opening_page() {
	local script folder
	script="$(find "$1" -name checkin-trainer.js)"
	folder="$(dirname "${script}")"
	cmp -s _extensions/checkin/checkin-open.template "${folder}/checkin-open.html" || fail "no opening page beside ${script}"
	cmp -s _extensions/checkin/checkin-open.js "${folder}/checkin-open.js" || fail "no script of the opening page beside ${script}"
}
# Quarto echoes the front matter itself, so that one line is left out.
hides_secret() {
	! grep -qF 'DoNotPrintMe' <<<"$(grep -v '^ *owner-secret:' <<<"${log}")" || fail "a message shows the secret"
}

render ok 0
silent
page_has '<script type="application/json" id="checkin-config">'
page_has '"relay":"https://checkin.example.workers.dev"'
page_has 'checkin.js'
page_has '"root":"./"'
# A single document is not part of a project.
page_has '"standalone":true'
page_has '"expiresAfter":72'
page_has '"controller":"Example \u003c/script> Training"'
page_has '"contact":"privacy@example.org"'
page_has '"legalBasis":"legitimate-interests"'
page_has '"interests":"Helping participants"'
page_has '"dpo":"dpo@example.org"'
page_has '"policyUrl":"https://example.org/privacy"'
page_has '"join":"Join"'
page_has '"leave":"Leave"'
page_lacks 'checkin-trainer'
[[ -z "$(find ok_files -name 'checkin-open*')" ]] || fail "a page without the trainer has the opening page"
page_text participant

render ok-localhost 0
silent
page_has '"relay":"http://localhost:8787"'

render off 0
silent
page_lacks 'checkin'

render other-format 0
silent
page_lacks 'checkin-config'
render other-typst 0 pdf
silent
# HTML slide formats other than Reveal.js are not pages either.
render other-slidy 0
silent
page_lacks 'checkin-config'

# A wrong option that does not stop the render is a warning.
render warn-option 0
says '(W) [checkin] privacy.dpo:'
page_has '<script type="application/json" id="checkin-config">'

render french 0
silent
page_has '"join":"Rejoindre"'
page_has '"leave":"Partir"'

# The text can come from a file, too.
render language-file 0
silent
page_has '"join":"Rejoindre"'
page_has '"leave":"Partir"'

for key in controller contact legal-basis; do
	render "stop-privacy-${key}" 1
	says "extensions.checkin.privacy.${key}"
done
render stop-interests 1
says 'privacy.interests'
render stop-basis 1
for basis in legitimate-interests consent contract public-task; do
	says "${basis}"
done
render stop-http 1
says 'HTTPS'
render stop-localhost-lookalike 1
says 'HTTPS'
for case in http relative script; do
	render "stop-policy-${case}" 1
	says 'extensions.checkin.privacy.policy-url'
done
says 'javascript:alert(1)'
for case in zero high fraction; do
	render "stop-expiry-${case}" 1
	says '1 to 168'
done
for case in stop-secret stop-secret-off; do
	render "${case}" 1
	says 'No secret goes in YAML'
	hides_secret
done
render stop-many 1
says 'HTTPS'
says '1 to 168'
says 'privacy.controller'
says 'privacy.contact'
says 'privacy.legal-basis'

# The page of the trainer gets its script, and leaves no trace without a relay.
render trainer 0
silent
page_has 'checkin-trainer.js'
page_has 'class="checkin-trainer"'
has_opening_page trainer_files
page_text trainer
for fixture in trainer-off trainer-slides; do
	render "${fixture}" 0
	silent
	page_lacks 'checkin-trainer'
done

# The document that a user copies holds its own trainer page.
cp "${root}/example.qmd" .
render example 0
silent
page_has '"standalone":true'
page_has 'class="checkin-trainer"'
page_has 'checkin-trainer.js'
# Outside a project, too, the trainer page needs all of its text.
page_text trainer

# A page below the root of a website points back to it, and the home page is not a single document.
mkdir -p site/pages
cp -R _extensions site/
printf 'project:\n  type: website\nlanguage:\n  checkin-join: "From the project"\n  checkin-trainer-start: "Trainer only, from the project"\n  checkin-trainer-of: "Both, from the project"\n' >site/_quarto.yml
printf 'language:\n  checkin-leave: "From the folder"\n' >site/pages/_metadata.yml
cp ok-localhost.qmd site/pages/page.qmd
cp trainer.qmd site/pages/trainer.qmd
cp ok-localhost.qmd site/index.qmd
name="project"
html="site/_site/pages/page.html"
log="$(quarto render site 2>&1)" || fail "the project does not render"
page_has '"root":"../"'
page_has '"join":"From the project"'
page_has '"leave":"From the folder"'
page_has '"trainer-of":"Both, from the project"'
page_lacks 'Trainer only, from the project'
page_text participant
name="project-trainer"
html="site/_site/pages/trainer.html"
page_has '"join":"From the project"'
page_has '"trainer-of":"Both, from the project"'
page_has '"trainer-start":"Trainer only, from the project"'
page_text trainer
page_lacks '"standalone"'
name="project-home"
html="site/_site/index.html"
page_has '"root":"./"'
page_lacks '"standalone"'

page_config() { sed -n 's/.*id="checkin-config">\(.*\)<\/script>.*/\1/p' "$1"; }
# same_on_quarto2 <what to render> <page>...: Quarto 2 writes the same configuration
# as the pages that Quarto 1 already wrote.
same_on_quarto2() {
	local target="$1" page status
	shift
	name="${target} on Quarto 2"
	for page in "$@"; do
		page_config "${page}" >"${page}.expected"
		[[ -s "${page}.expected" ]] || fail "no configuration from Quarto 1 in ${page}"
		rm -f "${page}"
	done
	log="$("${QUARTO2}" render "${target}" 2>&1)"
	status=$?
	[[ "${status}" -eq 0 ]] || fail "exit status ${status}: $(grep -m1 'Error' <<<"${log}")"
	for page in "$@"; do
		if [[ ! -f "${page}" ]]; then
			fail "no output written to ${page}"
		elif ! diff "${page}.expected" <(page_config "${page}") >/dev/null; then
			fail "another configuration in ${page}"
		fi
	done
}

if [[ -n "${QUARTO2:-}" ]]; then
	rm -rf site/_site/site_libs
	for fixture in example ok french language-file; do
		same_on_quarto2 "${fixture}.qmd" "${fixture}.html"
	done
	same_on_quarto2 site site/_site/index.html site/_site/pages/page.html site/_site/pages/trainer.html
	has_opening_page site/_site
	# The path of a language file in the project is relative to the project, not to the page.
	cp language-file.yml site/
	printf 'project:\n  type: website\nlanguage: language-file.yml\n' >site/_quarto.yml
	rm site/pages/_metadata.yml
	quarto render site >/dev/null 2>&1 || fail "Quarto 1 does not render the project"
	same_on_quarto2 site site/_site/index.html site/_site/pages/page.html
	# A path in `_metadata.yml` is relative to its folder, also for a page in a folder below.
	printf 'project:\n  type: website\n' >site/_quarto.yml
	printf 'language: folder-language.yml\n' >site/pages/_metadata.yml
	printf 'checkin-leave: "From the folder file"\n' >site/pages/folder-language.yml
	mkdir -p site/pages/deep site/pages/rooted
	cp ok-localhost.qmd site/pages/deep/page.qmd
	# A path that starts with `/` is relative to the project.
	printf 'language: /language-file.yml\n' >site/pages/rooted/_metadata.yml
	cp ok-localhost.qmd site/pages/rooted/page.qmd
	name="language file of a folder on Quarto 2"
	"${QUARTO2}" render site >/dev/null 2>&1 || fail "the project does not render"
	html="site/_site/pages/deep/page.html"
	page_has '"leave":"From the folder file"'
	html="site/_site/pages/rooted/page.html"
	page_has '"leave":"Partir"'
else
	echo "Quarto 2 checks skipped: QUARTO2 is not set."
fi

if [[ "${failures}" -gt 0 ]]; then
	echo "${failures} check(s) failed."
	exit 1
fi
echo "All render checks passed."
