// @ts-nocheck
import { tool } from "@opencode-ai/plugin"
import { execFile } from "child_process"
import { promisify } from "util"
import * as fs from "fs"
import * as path from "path"

const execFileAsync = promisify(execFile)

type Occurrence = {
  file: string
  line: number
  column: number
  lineText: string
  raw: string
}

type LiteralRecord = {
  canonical: string
  sample: string
  occurrences: Occurrence[]
}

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

function buildLineIndex(content: string) {
  const lineOffsets = [0]
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "\n") {
      lineOffsets.push(i + 1)
    }
  }
  return lineOffsets
}

function locatePosition(offsets: number[], position: number) {
  let low = 0
  let high = offsets.length - 1

  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const start = offsets[mid]
    const nextStart = mid + 1 < offsets.length ? offsets[mid + 1] : Number.POSITIVE_INFINITY

    if (position < start) {
      high = mid - 1
    } else if (position >= nextStart) {
      low = mid + 1
    } else {
      return { line: mid + 1, column: position - start + 1 }
    }
  }

  return { line: offsets.length, column: 1 }
}

function decodeLiteral(raw: string) {
  if (raw.length < 2) {
    return null
  }
  const quote = raw[0]
  const inner = raw.slice(1, -1)

  if (quote === "`") {
    return inner
  }

  const converted = `"${inner.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
  try {
    return JSON.parse(converted)
  } catch {
    return inner
  }
}

function sanitizeDisplay(value: string, maxLength = 80) {
  const escaped = value
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\s+/g, " ")
  if (escaped.length <= maxLength) {
    return escaped
  }
  return `${escaped.slice(0, maxLength - 3)}...`
}

function prepareIgnorePatterns(patterns: string[] | undefined, caseInsensitive: boolean) {
  if (!patterns) {
    return []
  }
  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern, caseInsensitive ? "i" : undefined)
    } catch (error) {
      throw new Error(`Pola pengecualian tidak valid "${pattern}": ${(error as Error).message}`)
    }
  })
}

export default tool({
  description:
    "Menganalisis literal string yang berulang dalam kode dan merekomendasikan kandidat untuk diekstrak menjadi konstanta.",
  args: {
    baseDir: tool.schema
      .string()
      .default(".")
      .describe("Direktori dasar analisis."),
    fileGlob: tool.schema
      .string()
      .default("**/*.{go,ts,tsx,js,jsx,py,rb}")
      .describe("Glob file yang akan dianalisis."),
    excludeGlob: tool.schema
      .array(tool.schema.string().min(1))
      .default(["vendor/**", "node_modules/**", "dist/**", "build/**"])
      .describe("Glob yang dikecualikan dari analisis."),
    minLength: tool.schema
      .number()
      .int()
      .positive()
      .default(6)
      .describe("Panjang minimal literal yang dianggap."),
    minOccurrences: tool.schema
      .number()
      .int()
      .positive()
      .default(3)
      .describe("Jumlah kemunculan minimal agar literal dilaporkan."),
    maxItems: tool.schema
      .number()
      .int()
      .positive()
      .max(200)
      .default(20)
      .describe("Jumlah kandidat teratas yang ditampilkan."),
    followSymlinks: tool.schema
      .boolean()
      .default(true)
      .describe("Ikuti symbolic link saat mencacah file."),
    caseInsensitive: tool.schema
      .boolean()
      .default(false)
      .describe("Anggap literal dengan perbedaan kapitalisasi sebagai sama."),
    ignorePatterns: tool.schema
      .array(tool.schema.string().min(1))
      .optional()
      .describe("Pola regex literal yang ingin diabaikan (mis. URL, GUID, dsb)."),
    allowMultiline: tool.schema
      .boolean()
      .default(false)
      .describe("Apakah literal multiline (mis. raw string Go) diikutkan."),
  },
  async execute(args) {
    const {
      baseDir,
      fileGlob,
      excludeGlob,
      minLength,
      minOccurrences,
      maxItems,
      followSymlinks,
      caseInsensitive,
      ignorePatterns,
      allowMultiline,
    } = args

    const cwd = path.resolve(baseDir ?? ".")
    const glob = fileGlob ?? "**/*.{go,ts,tsx,js,jsx,py,rb}"
    const excludes = excludeGlob ?? ["vendor/**", "node_modules/**", "dist/**", "build/**"]
    const ignoreRegexes = prepareIgnorePatterns(ignorePatterns, caseInsensitive ?? false)

    const rgArgs = ["--files", "--no-messages"]
    if (followSymlinks ?? true) {
      rgArgs.push("--follow")
    }
    if (glob) {
      rgArgs.push("--glob", glob)
    }
    for (const pattern of excludes) {
      rgArgs.push("--glob", `!${pattern}`)
    }
    rgArgs.push(".")

    const fileListOutput = await runRipgrep(rgArgs, cwd)
    if (!fileListOutput) {
      return "Tidak ada file yang cocok dengan kriteria pencarian."
    }

    const files = fileListOutput.split("\n").filter(Boolean)
    const literalMap = new Map<string, LiteralRecord>()
    const literalRegex = /"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|`([^`]+)`/gs

    for (const relativePath of files) {
      const absolutePath = path.resolve(cwd, relativePath)
      let content: string
      try {
        const realPath = await fs.promises.realpath(absolutePath);
        content = await fs.promises.readFile(realPath, "utf8")
      } catch {
        continue
      }

      const lineOffsets = buildLineIndex(content)
      const lines = content.split(/\r?\n/)

      literalRegex.lastIndex = 0
      let match: RegExpExecArray | null

      while ((match = literalRegex.exec(content)) !== null) {
        const rawLiteral = match[0]
        if (!rawLiteral) {
          continue
        }
        const decoded = decodeLiteral(rawLiteral)
        if (decoded === null) {
          continue
        }
        if (!allowMultiline && decoded.includes("\n")) {
          continue
        }

        const normalized = caseInsensitive ? decoded.toLowerCase() : decoded
        if (normalized.trim().length === 0) {
          continue
        }
        if (normalized.length < (minLength ?? 6)) {
          continue
        }

        if (ignoreRegexes.some((regex) => regex.test(decoded))) {
          continue
        }

        const position = locatePosition(lineOffsets, match.index ?? 0)
        const lineText = lines[position.line - 1] ?? ""
        const recordKey = normalized
        if (!literalMap.has(recordKey)) {
          literalMap.set(recordKey, {
            canonical: decoded,
            sample: decoded,
            occurrences: [],
          })
        }
        literalMap.get(recordKey)!.occurrences.push({
          file: relativePath,
          line: position.line,
          column: position.column,
          lineText,
          raw: decoded,
        })
      }
    }

    const candidates = Array.from(literalMap.values()).filter(
      (record) => record.occurrences.length >= (minOccurrences ?? 3)
    )

    if (candidates.length === 0) {
      return `Tidak ditemukan literal string yang memenuhi kriteria (minLength ${minLength}, minOccurrences ${minOccurrences}).`
    }

    candidates.sort((a, b) => {
      const diff = b.occurrences.length - a.occurrences.length
      if (diff !== 0) {
        return diff
      }
      return b.canonical.length - a.canonical.length
    })

    const limitedCandidates = candidates.slice(0, maxItems ?? 20)
    const lines: string[] = []
    lines.push(
      `Audit literal string — minLength ${minLength}, minOccurrences ${minOccurrences}, total kandidat ${limitedCandidates.length} (dari ${candidates.length})`
    )

    for (const record of limitedCandidates) {
      const occurrences = record.occurrences
      const uniqueFiles = new Set(occurrences.map((occ) => occ.file))
      const display = sanitizeDisplay(record.canonical)
      lines.push(
        `- "${display}" — panjang ${record.canonical.length}, muncul ${occurrences.length}x di ${uniqueFiles.size} file`
      )

      const sample = occurrences.slice(0, Math.min(occurrences.length, 5))
      for (const occ of sample) {
        const snippet = sanitizeDisplay(occ.lineText.trim(), 60)
        lines.push(`  ${occ.file}:${occ.line}:${occ.column} | ${snippet}`)
      }
      if (occurrences.length > sample.length) {
        lines.push(`  … ${occurrences.length - sample.length} lokasi tambahan`)
      }
      lines.push("  Saran: Ekstrak literal ini menjadi konstanta atau enum untuk konsistensi.")
    }

    return lines.join("\n")
  },
})
