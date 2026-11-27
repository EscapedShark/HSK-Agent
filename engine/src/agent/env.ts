import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_OPENAI_MODEL = "gpt-5.4-mini";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const ROOT_ENV = fileURLToPath(new URL("../../../.env", import.meta.url));
const VARIABLES = ["OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL"] as const;

/** The project's .env, unless HSK_ENV_FILE points elsewhere. Tests set it so they never read
 * the real key in the repository's .env. */
export function projectEnvPath(env: NodeJS.ProcessEnv = process.env) {
  return env.HSK_ENV_FILE?.trim() || ROOT_ENV;
}

export function parseDotEnv(source: string): Record<string, string> {
  const values: Record<string, string> = Object.create(null);
  for (const line of source.split(/\r?\n/)) {
    const assignment = /^(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*)$/.exec(line.trim());
    if (!assignment) continue;
    const [, key, raw] = assignment;
    if (raw.startsWith('"')) {
      const quoted = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(raw);
      if (quoted) {
        values[key] = quoted[1].replace(/\\(["\\nr])/g, (_, char: string) =>
          char === "n" ? "\n" : char === "r" ? "\r" : char);
      }
    } else if (raw.startsWith("'")) {
      const quoted = /^'([^']*)'\s*(?:#.*)?$/.exec(raw);
      if (quoted) values[key] = quoted[1];
    } else {
      values[key] = raw.split("#", 1)[0].trimEnd();
    }
  }
  return values;
}

export function readDotEnv(path = projectEnvPath()): Record<string, string> {
  try {
    return parseDotEnv(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null);
    throw new Error("无法读取仓库根目录的 .env 文件。");
  }
}

/** A non-empty value in the project's .env wins over the process environment, so a stale
 * machine-wide OPENAI_API_KEY cannot silently override the key the team put in .env. */
function preferFile(file: Record<string, string>, env: NodeJS.ProcessEnv, name: (typeof VARIABLES)[number]) {
  const fromFile = file[name]?.trim();
  return fromFile ? fromFile : env[name]?.trim();
}

export function loadOpenAIConfig(env = process.env, path = projectEnvPath(env)) {
  const file = readDotEnv(path);
  const apiKey = preferFile(file, env, "OPENAI_API_KEY");
  if (!apiKey) throw new Error("请在仓库根目录的 .env（或环境变量）中设置 OPENAI_API_KEY。");

  const model = preferFile(file, env, "OPENAI_MODEL") || DEFAULT_OPENAI_MODEL;
  const baseUrl = preferFile(file, env, "OPENAI_BASE_URL") || DEFAULT_BASE_URL;
  try {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/chat/completions`;
    return { apiKey, model, endpoint: url.href };
  } catch {
    throw new Error("OPENAI_BASE_URL 必须是有效的 HTTP(S) API 基础地址。");
  }
}
