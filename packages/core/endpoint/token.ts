import { timingSafeEqual } from "node:crypto";

const encoder = new TextEncoder();

/** The SHA-256 of `token` as 64 lowercase hex digits. */
export const hashToken = async (token: string): Promise<string> => {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));

    return new Uint8Array(digest).toHex();
};

/** A new device token: 32 random bytes in base64url, prefixed `lrs_`. */
export const newToken = (): string => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));

    return `lrs_${bytes.toBase64({ alphabet: "base64url", omitPadding: true })}`;
};

/** The name of the device whose hash matches `token`. It compares every hash, in constant time. */
export const findDevice = async (
    devices: Readonly<Record<string, { readonly token_sha256: string }>>,
    token: string,
): Promise<string | undefined> => {
    const hash = encoder.encode(await hashToken(token));
    let found: string | undefined;

    for (const [name, device] of Object.entries(devices)) {
        const stored = encoder.encode(device.token_sha256);

        if (stored.length === hash.length && timingSafeEqual(stored, hash)) found ??= name;
    }

    return found;
};
