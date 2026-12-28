// The websites of the theme check.
const quarto = [
  "cerulean", "cosmo", "cyborg", "darkly", "flatly", "journal", "litera", "lumen", "lux", "materia", "minty", "morph",
  "pulse", "quartz", "sandstone", "simplex", "sketchy", "slate", "solar", "spacelab", "superhero", "united", "vapor",
  "yeti", "zephyr",
].map((theme) => ({ name: theme, theme, schemes: ["light"] }));

const atelier = ["default", "quarto", "terminal"].flatMap((preset) =>
  ["navbar", "sidebar"].map((navigation) => ({
    name: `atelier-${preset}-${navigation}`,
    preset,
    navigation,
    schemes: ["light", "dark"],
  })),
);

export const sites = [...quarto, ...atelier];
