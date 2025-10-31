// @ts-nocheck
import { tool } from "@opencode-ai/plugin"
import { execFile } from "child_process"
import { promisify } from "util"
import * as path from "path"

const execFileAsync = promisify(execFile)

async function runRipgrep(args: string[], cwd: string) {
  try {
    const { stdout } = await execFileAsync("rg", args, { cwd })
    return stdout.trim()
  } catch (error) {
    if (typeof error === "object" && error) {
      const err = error as { code?: number | string; stdout?: string; stderr?: string }
      if (err.code === 1 && !err.stdout) {
        return ""
      }
      if (err.code === "ENOENT") {
        throw new Error("rg (ripgrep) tidak ditemukan. Instal rg untuk memakai tool ini.")
      }
      throw new Error(err.stderr?.trim() || "Gagal menjalankan rg.")
    }
    throw error
  }
}

export function formatContentMatches(output: string, limit: number) {
  if (!output) {
    return "Tidak ada kecocokan yang ditemukan."
  }

  const lines = output.split("\n").filter(Boolean)
  const capped = lines.slice(0, limit)
  const formatted = capped.map((line) => {
    const [file, lineNumber, column, ...rest] = line.split(":")
    return `${file}:${lineNumber}:${column} → ${rest.join(":").trim()}`
  })

  if (lines.length > capped.length) {
    formatted.push(`… ${lines.length - capped.length} baris tambahan terpotong oleh batas hasil.`)
  }

  return formatted.join("\n")
}

export function formatFileMatches(files: string[], limit: number) {
  if (files.length === 0) {
    return "Tidak ada file yang cocok."
  }

  const capped = files.slice(0, limit)
  const formatted = capped.map((file) => `- ${file}`)

  if (files.length > capped.length) {
    formatted.push(`… ${files.length - capped.length} file tambahan terpotong oleh batas hasil.`)
  }

  return formatted.join("\n")
}

export default tool({
  description:
    "Menavigasi struktur kode dengan mencari file atau isi menggunakan ripgrep.",
  args: {
    pattern: tool.schema.string().min(1).describe("Pola pencarian (regex untuk isi, substring untuk nama file)."),
    searchType: tool.schema
      .enum(["content", "files"])
      .default("content")
      .describe("Tipe pencarian: `content` untuk isi file, `files` untuk nama file."),
    fileFilter: tool.schema
      .string()
      .optional()
      .describe("Glob tambahan untuk membatasi file, mis. `*.ts` atau `src/**`."),
    maxResults: tool.schema
      .number()
      .int()
      .positive()
      .max(500)
      .default(50)
      .describe("Jumlah maksimum hasil yang ditampilkan."),
    baseDir: tool.schema
      .string()
      .optional()
      .describe("Direktori dasar pencarian. Default ke proyek saat ini."),
    caseInsensitive: tool.schema
      .boolean()
      .optional()
      .describe("Gunakan pencarian tanpa memperhatikan kapitalisasi."),
    followSymlinks: tool.schema
      .boolean()
      .default(true)
      .describe("Ikuti symbolic link saat pencarian dijalankan."),
  },
  async execute(args) {
    const baseDir = path.resolve(args.baseDir ?? ".")
    const maxResults = args.maxResults ?? 50
    const followSymlinks = args.followSymlinks ?? true

    if (args.searchType === "content") {
      const rgArgs = ["--vimgrep", "--no-heading", "--line-number", "--column", "--no-messages"]
      if (followSymlinks) {
        rgArgs.push("--follow")
      }
      if (args.caseInsensitive) {
        rgArgs.push("--ignore-case")
      }
      if (args.fileFilter) {
        rgArgs.push("--glob", args.fileFilter)
      }
      rgArgs.push(args.pattern, ".")

      const output = await runRipgrep(rgArgs, baseDir)
      const formatted = formatContentMatches(output, maxResults)

      return `Pencarian isi di ${baseDir}\n${formatted}`
    }

    const rgArgs = ["--files", "--no-messages"]
    if (followSymlinks) {
      rgArgs.push("--follow")
    }
    if (args.fileFilter) {
      rgArgs.push("--glob", args.fileFilter)
    }

    const output = await runRipgrep(rgArgs, baseDir)
    const allFiles = output ? output.split("\n").filter(Boolean) : []
    const pattern = args.caseInsensitive ? args.pattern.toLowerCase() : args.pattern
    const matches = allFiles.filter((file) =>
      args.caseInsensitive ? file.toLowerCase().includes(pattern) : file.includes(pattern)
    )

    const formatted = formatFileMatches(matches, maxResults)
    return `Pencarian file di ${baseDir}\n${formatted}`
  },
})
