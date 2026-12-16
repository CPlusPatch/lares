/** Where a Wyoming service listens, in the shape `Deno.connect` takes. */
export type ServiceAddress =
    | { readonly transport: "tcp"; readonly hostname: string; readonly port: number }
    | { readonly transport: "unix"; readonly path: string };

const unixPrefix = "unix://";

/** Parses `tcp://host:port` or `unix:///absolute/path`, and throws an `Error` for anything else. */
export const parseServiceUri = (uri: string): ServiceAddress => {
    if (uri.startsWith(unixPrefix)) {
        const path = uri.slice(unixPrefix.length);
        if (!path.startsWith("/") || path.length === 1 || path.includes("\0")) {
            throw new Error(`Invalid service URI ${uri}: unix:// needs an absolute path.`);
        }

        return { transport: "unix", path };
    }

    if (!uri.startsWith("tcp://")) {
        throw new Error(`Invalid service URI ${uri}: use tcp://host:port or unix:///path.`);
    }

    let url: URL;
    try {
        url = new URL(uri);
    } catch (error) {
        throw new Error(`Invalid service URI ${uri}: tcp:// needs a host and a port.`, {
            cause: error,
        });
    }

    if (url.hostname === "" || url.port === "") {
        throw new Error(`Invalid service URI ${uri}: tcp:// needs a host and a port.`);
    }

    if (url.username || url.password || url.search || url.hash || url.pathname.length > 1) {
        throw new Error(`Invalid service URI ${uri}: only a host and a port are allowed.`);
    }

    const port = Number(url.port);
    if (port < 1) throw new Error(`Invalid service URI ${uri}: the port must be 1 or more.`);

    return { transport: "tcp", hostname: url.hostname.replace(/^\[(.*)\]$/, "$1"), port };
};
