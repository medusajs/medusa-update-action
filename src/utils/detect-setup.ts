import * as fs from "fs";
import * as path from "path";
import * as core from "@actions/core";
import { parse as parseYaml } from "yaml";

function hasMedusaDeps(pkgJson: Record<string, unknown>): boolean {
  const depFields = ["dependencies", "devDependencies", "peerDependencies"];
  for (const field of depFields) {
    const deps = pkgJson[field] as Record<string, string> | undefined;
    if (deps) {
      for (const key of Object.keys(deps)) {
        if (key.startsWith("@medusajs/")) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasMedusaDepsAtPath(pkgPath: string): boolean {
  if (!fs.existsSync(pkgPath)) return false;
  try {
    return hasMedusaDeps(JSON.parse(fs.readFileSync(pkgPath, "utf-8")));
  } catch {
    return false;
  }
}

function readWorkspacePatterns(rootDir: string): string[] {
  const pnpmWorkspace = path.join(rootDir, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmWorkspace)) {
    try {
      const packages = parseYaml(fs.readFileSync(pnpmWorkspace, "utf-8"))?.packages;
      if (Array.isArray(packages)) return packages;
    } catch {
      // ignore
    }
  }

  const rootPkg = path.join(rootDir, "package.json");
  if (fs.existsSync(rootPkg)) {
    try {
      const workspaces = JSON.parse(fs.readFileSync(rootPkg, "utf-8")).workspaces;
      const packages = Array.isArray(workspaces) ? workspaces : workspaces?.packages;
      if (Array.isArray(packages)) return packages;
    } catch {
      // ignore
    }
  }

  return [];
}

function globWorkspacePackageJsonFiles(rootDir: string, patterns: string[]): string[] {
  const toPkgGlobs = (globs: string[]) => globs.map((g) => path.posix.join(g, "package.json"));
  const include = toPkgGlobs(patterns.filter((p) => !p.startsWith("!")));
  if (include.length === 0) return [];

  const options = { cwd: rootDir, exclude: (p: string) => path.basename(p) === "node_modules" };
  const negated = toPkgGlobs(patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1)));
  const excluded = new Set(negated.length ? fs.globSync(negated, options) : []);

  return fs
    .globSync(include, options)
    .filter((p) => !excluded.has(p))
    .map((p) => path.join(rootDir, p))
    .sort();
}

function findMedusaPackageJsonFiles(
  rootDir: string,
  isMonorepo: boolean,
  appsDirectory: string
): string[] {
  const rootPkg = path.join(rootDir, "package.json");

  if (!isMonorepo) {
    return hasMedusaDepsAtPath(rootPkg) ? [rootPkg] : [];
  }

  const results = new Set<string>();
  const workspacePatterns = readWorkspacePatterns(rootDir);

  const appsDir = path.join(rootDir, appsDirectory);
  if (fs.existsSync(appsDir)) {
    const entries = fs.readdirSync(appsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pkgPath = path.join(appsDir, entry.name, "package.json");
      if (hasMedusaDepsAtPath(pkgPath)) {
        results.add(pkgPath);
      }
    }
  } else if (workspacePatterns.length === 0) {
    core.warning(`Apps directory "${appsDirectory}" not found under ${rootDir}.`);
  }

  for (const pkgPath of globWorkspacePackageJsonFiles(rootDir, workspacePatterns)) {
    if (pkgPath !== rootPkg && hasMedusaDepsAtPath(pkgPath)) {
      results.add(pkgPath);
    }
  }

  // The monorepo root can hold @medusajs/* dev tooling (e.g. @medusajs/eslint-plugin)
  if (hasMedusaDepsAtPath(rootPkg)) {
    results.add(rootPkg);
  }

  return [...results];
}

function detectPackageManager(rootDir: string): string {
  if (fs.existsSync(path.join(rootDir, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  if (fs.existsSync(path.join(rootDir, "yarn.lock"))) {
    return "yarn";
  }
  return "npm";
}

function detectIsMonorepo(rootDir: string): boolean {
  if (fs.existsSync(path.join(rootDir, "pnpm-workspace.yaml"))) {
    return true;
  }
  if (fs.existsSync(path.join(rootDir, "turbo.json"))) {
    return true;
  }
  if (fs.existsSync(path.join(rootDir, "lerna.json"))) {
    return true;
  }
  const rootPkg = path.join(rootDir, "package.json");
  if (fs.existsSync(rootPkg)) {
    try {
      const content = JSON.parse(fs.readFileSync(rootPkg, "utf-8"));
      if (content.workspaces) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

function detectBuildScriptName(rootDir: string, medusaPkgPaths: string[]): string {
  if (fs.existsSync(path.join(rootDir, "turbo.json"))) {
    const rootPkg = path.join(rootDir, "package.json");
    if (fs.existsSync(rootPkg)) {
      try {
        const content = JSON.parse(fs.readFileSync(rootPkg, "utf-8"));
        if (content.scripts?.build) {
          return "build";
        }
      } catch {
        // ignore
      }
    }
    return "turbo build";
  }

  const rootPkgPath = path.join(rootDir, "package.json");
  if (fs.existsSync(rootPkgPath)) {
    try {
      const content = JSON.parse(fs.readFileSync(rootPkgPath, "utf-8"));
      if (content.scripts?.build) {
        return "build";
      }
    } catch {
      // ignore
    }
  }

  for (const pkgPath of medusaPkgPaths) {
    try {
      const content = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      if (content.scripts?.build) {
        return "build";
      }
    } catch {
      // ignore
    }
  }

  return "build";
}

export function detectSetup(
  rootDir: string,
  appsDirectory: string
): { packageManager: string; buildScriptName: string; medusaPkgPaths: string[] } | null {
  core.info(`Detecting setup in: ${rootDir}`);

  const packageManager = detectPackageManager(rootDir);
  core.info(`Package manager: ${packageManager}`);

  const isMonorepo = detectIsMonorepo(rootDir);
  core.info(`Is monorepo: ${isMonorepo}`);
  if (isMonorepo) {
    core.info(`Apps directory: ${appsDirectory}`);
  }

  const medusaPkgPaths = findMedusaPackageJsonFiles(rootDir, isMonorepo, appsDirectory);
  core.info(`Found ${medusaPkgPaths.length} package.json file(s) with @medusajs/* deps:`);
  medusaPkgPaths.forEach((p) => core.info(`  - ${p}`));

  if (medusaPkgPaths.length === 0) {
    core.setFailed("No package.json files with @medusajs/* dependencies found.");
    return null;
  }

  const buildScriptName = detectBuildScriptName(rootDir, medusaPkgPaths);
  core.info(`Build script name: ${buildScriptName}`);

  core.setOutput("PACKAGE_MANAGER", packageManager);
  core.setOutput("IS_MONOREPO", String(isMonorepo));
  core.setOutput("BUILD_SCRIPT_NAME", buildScriptName);
  core.setOutput("PKGJSON_PATHS", medusaPkgPaths.join("\n"));

  return { packageManager, buildScriptName, medusaPkgPaths };
}
