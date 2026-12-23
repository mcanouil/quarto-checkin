--- Checkin - Filter
--- @module "checkin"
--- @license MIT License
--- @copyright 2026 Mickaël Canouil
--- @author Mickaël Canouil
--- @brief Pandoc AST filter for checkin.
--- @description A Quarto extension that shows a trainer where workshop participants are and who needs help, live and end-to-end encrypted, with no accounts and no attendance record.

--- Extension name constant
local EXTENSION_NAME = 'checkin'

--- Load modules as needed:
--- local str = require(quarto.utils.resolve_path('_vendor/quarto-lua-modules/string.lua'):gsub('%.lua$', ''))
--- local log = require(quarto.utils.resolve_path('_vendor/quarto-lua-modules/logging.lua'):gsub('%.lua$', ''))
--- local meta = require(quarto.utils.resolve_path('_vendor/quarto-lua-modules/metadata.lua'):gsub('%.lua$', ''))

--- Process Div elements
--- @param el pandoc.Div
--- @return pandoc.Div
local function process_div(el)
  -- Check if this div should be processed
  if not el.classes:includes('checkin') then
    return el
  end

  -- Process the element
  -- Add your transformation logic here

  return el
end

--- Process Header elements
--- @param el pandoc.Header
--- @return pandoc.Header
local function process_header(el)
  -- Add header processing logic here
  return el
end

return {
  { Div = process_div },
  { Header = process_header }
}
