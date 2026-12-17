import { getLogger } from "@logtape/logtape";

const logger = getLogger(["lares", "home_assistant"]);

/** Reads a Home Assistant token from `path`, and warns if other users can read the file. */
export const readToken = async (path: string): Promise<string> => {
    let token: string;
    let mode: number | null;

    try {
        token = (await Deno.readTextFile(path)).trim();
        ({ mode } = await Deno.stat(path));
    } catch (error) {
        throw new Error(
            `Can't read the Home Assistant token file ${path}: ${(error as Error).message}`,
            { cause: error },
        );
    }

    if (token === "") throw new Error(`The Home Assistant token file ${path} is empty.`);

    if (mode !== null && (mode & 0o077) !== 0) {
        logger.warn("The token file {path} can be read by other users. Run `chmod 600` on it.", {
            path,
        });
    }

    return token;
};
