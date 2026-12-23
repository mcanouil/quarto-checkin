--- @module "checkin"
--- @license MIT
--- @copyright 2026 Mickaël Canouil
--- @author Mickaël Canouil
---
--- Checks the options of an HTML page and hands them to the browser code.

local EXTENSION_NAME = "checkin"

--- @param path string A Lua file, relative to this one
--- @return table
local function load_module(path)
	return require((quarto.utils.resolve_path(path):gsub("%.lua$", "")))
end

local config = load_module("checkin-config.lua")
local log = load_module("_vendor/quarto-lua-modules/logging.lua")
local schema = load_module("_vendor/quarto-wizard/schema.lua")
local check = load_module("_vendor/quarto-lua-modules/schema-check.lua")

--- Warns about unknown options and wrong types.
local checker = check.new(schema, EXTENSION_NAME)

--- Read the interface text: English, then the language of the document,
--- then the `language` keys of the document.
--- @param meta table Document metadata
--- @return table<string, string> Keys without the `checkin-` prefix
local function interface_text(meta)
	local lang = meta.lang and pandoc.utils.stringify(meta.lang) or "en"
	local names = { "_language.yml", "_language-" .. (lang:match("^%a+") or "en"):lower() .. ".yml" }
	local sources = {}
	for _, name in ipairs(names) do
		local file = io.open(quarto.utils.resolve_path(name), "r")
		if file then
			sources[#sources + 1] = pandoc.read("---\n" .. file:read("a") .. "\n---\n", "markdown").meta
			file:close()
		end
	end
	sources[#sources + 1] = meta.language

	local result = {}
	for _, source in ipairs(sources) do
		for key, value in pairs(source) do
			local short = key:match("^checkin%-(.+)$")
			if short then
				result[short] = pandoc.utils.stringify(value)
			end
		end
	end
	return result
end

--- @return string The relative path from the page to the site root, ending in `/`
local function site_root()
	local offset = quarto.project.offset
	if offset == nil or offset == "" then
		return "./"
	end
	return (offset:gsub("/*$", "/"))
end

--- @param meta table Document metadata
--- @return nil
local function run(meta)
	if not quarto.doc.is_format("html:js") or quarto.doc.is_format("revealjs") then
		return nil
	end

	local _, resolved = checker:options(meta)
	local cfg = config.read(resolved and resolved.merged or {})
	local problems = config.problems(cfg, meta.extensions and meta.extensions[EXTENSION_NAME])
	if #problems > 0 then
		for _, problem in ipairs(problems) do
			log.log_error(EXTENSION_NAME, problem)
		end
		-- Quarto 1 logs an error raised in a filter and still writes the page.
		os.exit(1)
	end
	if not cfg.relay then
		return nil
	end

	cfg.root = site_root()
	cfg.text = interface_text(meta)
	-- `<` is escaped so that no value can close the script element.
	local json = quarto.json.encode(cfg):gsub("<", "\\u003c")
	quarto.doc.include_text("in-header", '<script type="application/json" id="checkin-config">' .. json .. "</script>")
	quarto.doc.add_html_dependency({ name = EXTENSION_NAME, scripts = { "checkin.js" } })
	return nil
end

return { { Meta = run } }
