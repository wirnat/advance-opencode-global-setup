// @ts-nocheck
import { tool } from "@opencode-ai/plugin";
import * as fs from "fs/promises";
import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";

const exec = promisify(execFile);
const DEFAULT_MODULES_DIR = "modules";
const DOC_FILENAME = "AGENTS.md";

const toPosix = (value: string) => value.replace(/\\/g, "/");
const joinPosix = (...segments: string[]) => toPosix(path.join(...segments));
const truncateMiddle = (value: string, max = 160) =>
  value.length > max ? `${value.slice(0, max - 3)}...` : value;

const pathExists = async (candidate: string) => {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
};

const readJSONFile = async (filePath: string) => {
  const exists = await pathExists(filePath);
  if (!exists) return undefined;
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw);
};

const escapeTableCell = (value: string) => String(value ?? "").replace(/[|\\]/g, "\\$&");

const buildAgentTable = (agents: Array<{ id: string; model: string; description: string }>) => {
  if (!agents.length) {
    return "No agent metadata available in opencode.json.";
  }
  const header = "| Agent | Model | Description |\n| --- | --- | --- |";
  const rows = agents.map((agent) => {
    const desc = truncateMiddle(agent.description.replace(/\s+/g, " ").trim());
    return `| ${escapeTableCell(agent.id)} | ${escapeTableCell(agent.model)} | ${escapeTableCell(desc)} |`;
  });
  return [header, ...rows].join("\n");
};

const formatChangeList = (changes: Array<{ status: string; relPath: string }>) => {
  if (!changes.length) {
    return "- No recent module-specific changes detected.";
  }
  return changes
    .map((change) => `- [${change.status}] ${change.relPath}`)
    .join("\n");
};

const detectChangedModules = async (projectRoot: string, modulesDir: string) => {
  const changesByModule: Map<string, Array<{ status: string; relPath: string }>> = new Map();
  try {
    const { stdout } = await exec("git", ["status", "--porcelain"], { cwd: projectRoot });
    const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    const modulesPrefix = joinPosix(modulesDir, "");
    for (const line of lines) {
      if (line.length < 3) continue;
      const status = line.slice(0, 2).trim() || line.slice(0, 2);
      let relPath = line.slice(3).trim();
      if (!relPath) continue;
      if (relPath.includes(" -> ")) {
        const segments = relPath.split(" -> ");
        relPath = segments[segments.length - 1];
      }
      const relPosix = toPosix(relPath);
      if (!relPosix.startsWith(modulesPrefix)) {
        continue;
      }
      const remainder = relPosix.slice(modulesPrefix.length);
      const [moduleName, ...rest] = remainder.split("/");
      if (!moduleName) continue;
      const moduleRelPath = joinPosix(modulesDir, moduleName);
      const moduleChanges = changesByModule.get(moduleRelPath) || [];
      moduleChanges.push({ status, relPath: relPosix });
      changesByModule.set(moduleRelPath, moduleChanges);
    }
  } catch (error) {
    // Ignore git errors; caller will handle fallback messaging.
  }
  return changesByModule;
};

const listModuleDirectories = async (modulesRoot: string) => {
  const entries = await fs.readdir(modulesRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(modulesRoot, entry.name));
};

const buildDocumentation = (
  moduleName: string,
  moduleRelPath: string,
  agentTable: string,
  changes: Array<{ status: string; relPath: string }>,
  projectRelativeDocs: Array<string>
) => {
  const timestamp = new Date().toISOString();
  const docSections = [
    `# AGENTS — ${moduleName}`,
    `\n_Last synced: ${timestamp}_\n`,
    "## Shared Agents",
    agentTable,
    "\n## Module Context",
    `- Module path: \`${moduleRelPath}\``,
    `- Documentation file: \`${path.posix.join(moduleRelPath, DOC_FILENAME)}\``,
    projectRelativeDocs.length
      ? projectRelativeDocs.map((docPath) => `- Linked doc: ${docPath}`).join("\n")
      : "- Linked doc: (none)",
    "\n## Recent Changes",
    formatChangeList(changes),
  ];
  return docSections.join("\n") + "\n";
};

export default tool({
  description: "Synchronize module-level AGENTS.md documentation for modules under a target directory.",
  args: {
    projectRoot: tool.schema.string().optional().describe("Workspace root (defaults to current working directory)."),
    updateAll: tool.schema.boolean().optional().default(false).describe("If true, refresh AGENTS.md for every module regardless of git changes."),
  },
  async execute({ projectRoot, updateAll }, _context) {
    const resolvedProjectRoot = path.resolve(projectRoot || process.cwd());
    const opencodeConfig = await readJSONFile(path.join(resolvedProjectRoot, "opencode.json"));
    const modulesDirRaw = typeof opencodeConfig?.module_dir === "string" && opencodeConfig.module_dir.trim()
      ? opencodeConfig.module_dir.trim()
      : DEFAULT_MODULES_DIR;
    const resolvedModulesDir = toPosix(path.normalize(modulesDirRaw));
    const modulesRoot = path.join(resolvedProjectRoot, resolvedModulesDir);

    if (!(await pathExists(modulesRoot))) {
      return `Modules directory not found: ${modulesRoot}`;
    }

    const agentEntries = opencodeConfig?.agent
      ? Object.entries(opencodeConfig.agent).map(([id, payload]) => {
          const model = typeof payload?.model === "string" ? payload.model : "(unknown)";
          const description = typeof payload?.description === "string" ? payload.description : "";
          return { id, model, description };
        })
      : [];
    const agentTable = buildAgentTable(agentEntries);

    const moduleDirs = await listModuleDirectories(modulesRoot);
    const changesByModule = await detectChangedModules(resolvedProjectRoot, resolvedModulesDir);

    const modulesToUpdate = new Set<string>();
    for (const moduleDir of moduleDirs) {
      const relPath = path.relative(resolvedProjectRoot, moduleDir) || "";
      const normRel = toPosix(relPath);
      const moduleHasDoc = await pathExists(path.join(moduleDir, DOC_FILENAME));
      if (updateAll || !moduleHasDoc) {
        modulesToUpdate.add(normRel);
      }
      const changeKey = joinPosix(resolvedModulesDir, path.basename(moduleDir));
      if (changesByModule.has(changeKey)) {
        modulesToUpdate.add(normRel);
      }
    }

    // Include modules discovered purely from git changes (e.g., newly added dirs).
    for (const [moduleRel] of changesByModule.entries()) {
      if (!moduleDirs.find((dir) => toPosix(path.relative(resolvedProjectRoot, dir)) === moduleRel)) {
        modulesToUpdate.add(moduleRel);
      }
    }

    if (!modulesToUpdate.size) {
      return "No modules required documentation updates.";
    }

    const updatedSummaries: string[] = [];

    for (const moduleRelPosix of modulesToUpdate) {
      const moduleAbsolute = path.join(resolvedProjectRoot, moduleRelPosix);
      if (!(await pathExists(moduleAbsolute))) {
        // Skip modules that no longer exist.
        continue;
      }

      const moduleName = path.basename(moduleAbsolute);
      const moduleRelPathNormalized = toPosix(moduleRelPosix);
      const changeKey = joinPosix(resolvedModulesDir, moduleName);
      const moduleChanges = changesByModule.get(changeKey) || [];
      const docContent = buildDocumentation(moduleName, moduleRelPathNormalized, agentTable, moduleChanges, []);
      const docPath = path.join(moduleAbsolute, DOC_FILENAME);
      await fs.mkdir(moduleAbsolute, { recursive: true });
      await fs.writeFile(docPath, docContent, "utf8");
      updatedSummaries.push(`${moduleRelPathNormalized}/${DOC_FILENAME}`);
    }

    if (!updatedSummaries.length) {
      return "Modules required updates were missing on disk; no files were written.";
    }

    const resultLines = [
      "Sync completed.",
      `Project root: ${resolvedProjectRoot}`,
      `Modules dir: ${resolvedModulesDir}`,
      `Updated documentation files (${updatedSummaries.length}):`,
      ...updatedSummaries.map((entry) => `- ${entry}`),
    ];

    return resultLines.join("\n");
  },
});
