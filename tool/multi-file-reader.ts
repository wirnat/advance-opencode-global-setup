// @ts-nocheck

import { tool } from "@opencode-ai/plugin";
import * as fs from "fs/promises"
import * as path from "path"

async function gatherFiles(targetPath: string, recursive: boolean): Promise<string[]> {
  const stats = await fs.stat(targetPath)
  if (stats.isFile()) {
    return [targetPath]
  }
  if (!stats.isDirectory()) {
    return []
  }

  const entries = await fs.readdir(targetPath, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const entryPath = path.join(targetPath, entry.name)
    if (entry.isFile()) {
      files.push(entryPath)
    } else if (recursive && entry.isDirectory()) {
      const nested = await gatherFiles(entryPath, true)
      files.push(...nested)
    }
  }
  return files
}

function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.slice(0, 512)
  return sample.includes(0)
}

export default tool({
  description: "Membaca beberapa file sekaligus. Mendukung direktori dan daftar path.",
  args: {
    paths: tool.schema
      .array(tool.schema.string().min(1))
      .min(1)
      .describe("Daftar path file/direktori yang akan dibaca."),
    recursive: tool.schema
      .boolean()
      .default(false)
      .describe("Jika true, baca semua file dalam direktori secara rekursif."),
    maxFileSizeKB: tool.schema
      .number()
      .default(1024)
      .describe("Batas ukuran file (KB). File yang lebih besar akan dilewati."),
    includeBinary: tool.schema
      .boolean()
      .default(false)
      .describe("Jika false, file binari dilewati."),
  },
  async execute(args) {
    const maxSizeBytes = Math.max(1, Math.floor(args.maxFileSizeKB ?? 1024)) * 1024
    const recursive = args.recursive ?? false
    const includeBinary = args.includeBinary ?? false

    const seen = new Set<string>()
    const results: string[] = []

    for (const inputPath of args.paths) {
      const absolutePath = path.resolve(process.cwd(), inputPath)
      try {
        const files = await gatherFiles(absolutePath, recursive)
        if (files.length === 0) {
          results.push(`# ${absolutePath}\nTidak ada file yang dibaca.`)
          continue
        }

        for (const filePath of files) {
          if (seen.has(filePath)) {
            continue
          }
          seen.add(filePath)
          try {
            const stat = await fs.stat(filePath)
            if (stat.size > maxSizeBytes) {
              results.push(`# ${filePath}\n[SKIP] Ukuran file ${stat.size} byte melebihi batas ${maxSizeBytes} byte.`)
              continue
            }

            const buffer = await fs.readFile(filePath)
            if (!includeBinary && looksBinary(buffer)) {
              results.push(`# ${filePath}\n[SKIP] File terdeteksi sebagai binari.`)
              continue
            }

            results.push(`# ${filePath}\n${buffer.toString("utf8")}`)
          } catch (fileError) {
            results.push(`# ${filePath}\n[ERROR] ${(fileError as Error).message}`)
          }
        }
      } catch (error) {
        results.push(`# ${absolutePath}\n[ERROR] ${(error as Error).message}`)
      }
    }

    if (results.length === 0) {
      return "Tidak ada file yang dibaca."
    }

    return results.join("\n\n")
  },
})
