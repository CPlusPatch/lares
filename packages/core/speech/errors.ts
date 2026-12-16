/** An error a speech service reported in a Wyoming `error` event. */
export class SpeechError extends Error {
    readonly code?: string;

    constructor(message: string, options: { code?: string } = {}) {
        super(message);
        this.name = "SpeechError";
        this.code = options.code;
    }
}
