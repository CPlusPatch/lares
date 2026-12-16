const lines = [
    "One moment.",
    "Let me look into that.",
    "Allow me to check.",
    "I shall find out.",
    "Let me see.",
];

/** Picks a line to say before a slow tool, at random and never the same line twice in a row. */
export const acknowledgements = (random: () => number = Math.random): () => string => {
    let last: string | undefined;

    return () => {
        const pool = lines.filter((line) => line !== last);
        const line = pool[Math.floor(random() * pool.length)];

        last = line;

        return line;
    };
};
