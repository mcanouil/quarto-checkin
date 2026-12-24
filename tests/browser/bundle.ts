import { build } from "esbuild";

/** The given modules of `src`, as one script that sets a global variable. */
export async function bundle(name: string, ...modules: string[]): Promise<string> {
  const { outputFiles } = await build({
    stdin: {
      contents: modules.map((module) => `export * from "./src/${module}";`).join("\n"),
      resolveDir: ".",
    },
    bundle: true,
    format: "iife",
    globalName: name,
    write: false,
  });
  return outputFiles[0]!.text;
}
