import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function build() {
  const result = await esbuild.build({
    entryPoints: [path.join(__dirname, "app.ts")],
    bundle: true,
    format: "iife",
    minify: true,
    write: false,
    target: ["es2022"],
    logLevel: "info",
  });

  const jsCode = result.outputFiles[0].text;
  const template = fs.readFileSync(path.join(__dirname, "template.html"), "utf8");
  // Prevent accidental </script> termination inside inline bundle
  const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");
  const finalHtml = template.replace(
    "<!-- INLINE_BUNDLE -->",
    `<script>\n${safeJs}\n</script>`
  );

  const distDir = path.join(rootDir, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const outPath = path.join(distDir, "app.html");
  fs.writeFileSync(outPath, finalHtml, "utf8");
  console.log(`Built single-file MCP App UI -> ${outPath} (${Buffer.byteLength(finalHtml)} bytes)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
