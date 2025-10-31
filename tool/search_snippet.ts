// @ts-nocheck
import { tool } from "@opencode-ai/plugin";
import * as os from "os";
import * as path from "path";
import * as fs from "fs/promises";
import * as fastGlob from "fast-glob";

type SnippetEntry = {
  name: string;
  prefix?: string | string[];
  body: string | string[];
  description?: string;
  filePath: string;
};

export default tool({
  description: "Search for snippet entries matching keyword (filter first before parsing full JSON)",
  args: {
    keyword: tool.schema.string().describe("Keyword to search snippet"),
    languageFilter: tool.schema.string().optional().describe("Optional language / snippet file filter (e.g. dart)"),
    limit: tool.schema.number().default(5),
  },
  async execute({ keyword, languageFilter, limit }, _context) {
    const home = os.homedir();
    const platform = os.platform();

    const patterns: string[] = [];

    // snippet file patterns by OS
    if (platform === "darwin") {
      patterns.push(
        path.join(home, "Library/Application Support/Code/User/snippets/*.json"),
        path.join(home, "Library/Application Support/Code/User/profiles/*/snippets/*.json")
      );
    } else if (platform === "win32") {
      const appdata = process.env.APPDATA || "";
      patterns.push(
        path.join(appdata, "Code/User/snippets/*.json"),
        path.join(appdata, "Code/User/profiles/*/snippets/*.json")
      );
    } else {
      // linux
      patterns.push(
        path.join(home, ".config/Code/User/snippets/*.json"),
        path.join(home, ".config/Code/User/profiles/*/snippets/*.json")
      );
    }

    // Jika user memberi languageFilter (misal "dart"), kita bisa masukkan pola spesifik supaya hanya file "dart.json"
    if (languageFilter) {
      // ubah pola menjadi spesifik
      for (let i = 0; i < patterns.length; i++) {
        // ganti *.json menjadi languageFilter + ".json"
        patterns[i] = patterns[i].replace("*.json", `${languageFilter}.json`);
      }
    }

    // Dapatkan file paths dengan glob
    const files = await fastGlob.glob(patterns, { onlyFiles: true });

    const resultSnippets: SnippetEntry[] = [];

    for (const fp of files) {
      try {
        // Baca file sebagai teks (seluruhnya atau sebagian)
        const txt = await fs.readFile(fp, "utf-8");

        // Jika file teks tidak mengandung keyword sama sekali, skip
        if (!txt.toLowerCase().includes(keyword.toLowerCase())) {
          continue;
        }

        // Hanya parse JSON karena ada kata kunci
        let json: any;
        try {
          json = JSON.parse(txt);
        } catch (err) {
          console.warn(`Gagal parse JSON di ${fp}: ${err}`);
          continue;
        }

        // Iterasi snippet entries dalam file
        for (const name of Object.keys(json)) {
          const ent = json[name];
          // ent.body bisa array atau string
          const bodyStr = Array.isArray(ent.body) ? ent.body.join("\n") : ent.body.toString();
          const prefixStr = ent.prefix
            ? (Array.isArray(ent.prefix) ? ent.prefix.join(" ") : ent.prefix.toString())
            : "";

          const combined = (name + " " + prefixStr + " " + bodyStr).toLowerCase();

          if (combined.includes(keyword.toLowerCase())) {
            resultSnippets.push({
              name,
              prefix: ent.prefix,
              body: ent.body,
              description: ent.description,
              filePath: fp,
            });
            if (resultSnippets.length >= limit) {
              break;
            }
          }
        }
      } catch (err) {
        console.warn(`Gagal baca snippet file ${fp}: ${err}`);
      }
      if (resultSnippets.length >= limit) {
        break;
      }
    }

    const formatPreview = (value: string | string[] | undefined) => {
      if (!value) return "-";
      const raw = Array.isArray(value) ? value.join(" ") : value.toString();
      const normalized = raw.replace(/\s+/g, " ").trim();
      return normalized.length > 160 ? normalized.slice(0, 157) + "..." : normalized;
    };

    const lines: string[] = [];
    lines.push(`Total snippet files scanned: ${files.length}`);
    lines.push(`Matches returned: ${resultSnippets.length}`);

    if (resultSnippets.length === 0) {
      lines.push(`No snippets matched keyword "${keyword}".`);
    } else {
      lines.push("");
      resultSnippets.forEach((snippet, idx) => {
        lines.push(`#${idx + 1} ${snippet.name}`);
        lines.push(`  file     : ${snippet.filePath}`);
        lines.push(`  prefix   : ${formatPreview(snippet.prefix)}`);
        lines.push(`  body     : ${formatPreview(snippet.body)}`);
        if (snippet.description) {
          lines.push(`  desc     : ${formatPreview(snippet.description)}`);
        }
        lines.push("");
      });
    }

    return lines.join("\n");
  }
});
