import { parse } from "@std/toml";
import { z } from "zod";
import { defaultPolicy, type Policy } from "../tools/policy.ts";
import { configSchema, type ParsedConfig } from "./schema.ts";

/** The loaded config, with the store path and policy filled in. */
export type Config = Omit<ParsedConfig, "store" | "policy"> & {
    readonly store: { readonly path: string };
    readonly policy: Policy;
};

type Env = Record<string, string | undefined>;
type Tree = { [key: string]: unknown };

const isTree = (value: unknown): value is Tree =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const deepMerge = (base: Tree, over: Tree): Tree => {
    const result: Tree = { ...base };

    for (const [key, value] of Object.entries(over)) {
        const current = result[key];
        result[key] = isTree(current) && isTree(value) ? deepMerge(current, value) : value;
    }

    return result;
};

const homeDir = (env: Env, name: string, fallback: string, what: string): string => {
    const base = env[name] || (env.HOME ? `${env.HOME}/${fallback}` : undefined);
    if (!base) throw new Error(`Can't find ${what}: set ${name} or HOME.`);

    return base;
};

/**
 * Reads the config from `LARES_*` variables: `LARES_BRAIN__MODELS__FAST` sets `brain.models.fast`.
 * Keys are lowercased, so case-sensitive ones such as policy tool names can only be set in the file.
 */
export const envConfig = (env: Env): Tree => {
    const tree: Tree = {};

    for (const [name, value] of Object.entries(env)) {
        if (!name.startsWith("LARES_") || name === "LARES_CONFIG" || value === undefined) continue;

        const keys = name.slice("LARES_".length).toLowerCase().split("__");
        let node = tree;

        for (const key of keys.slice(0, -1)) {
            const next = node[key];
            node = node[key] = isTree(next) ? next : {};
        }
        node[keys[keys.length - 1]] = value;
    }

    return tree;
};

/**
 * Loads the config: schema defaults, then the TOML file, then `LARES_*` variables. The file is
 * `options.path`, else `LARES_CONFIG`, else `config.toml` under the XDG config directory. A missing
 * default file means defaults, but a missing explicit one throws.
 */
export const loadConfig = async (options: {
    env: Env;
    path?: string;
    readTextFile?: (path: string) => Promise<string>;
}): Promise<Config> => {
    const { env } = options;
    const readTextFile = options.readTextFile ?? Deno.readTextFile;
    const explicit = options.path ?? env.LARES_CONFIG;
    const path = explicit ||
        `${homeDir(env, "XDG_CONFIG_HOME", ".config", "the config directory")}/lares/config.toml`;

    let file: Tree = {};
    try {
        file = parse(await readTextFile(path));
    } catch (error) {
        if (!(error instanceof Deno.errors.NotFound) || explicit) {
            throw new Error(`Can't load config ${path}: ${(error as Error).message}`, {
                cause: error,
            });
        }
    }

    const result = configSchema.safeParse(deepMerge(file, envConfig(env)));
    if (!result.success) {
        throw new Error(
            `Invalid config (${path} and LARES_* variables):\n${z.prettifyError(result.error)}`,
            {
                cause: result.error,
            },
        );
    }

    const { store, policy, ...rest } = result.data;

    return {
        ...rest,
        store: {
            path: store.path ??
                `${
                    homeDir(env, "XDG_STATE_HOME", ".local/state", "the state directory")
                }/lares/lares.db`,
        },
        policy: {
            classes: { ...defaultPolicy.classes, ...policy.classes },
            tools: { ...defaultPolicy.tools, ...policy.tools },
        },
    };
};
