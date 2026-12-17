/** The line for `language`, or the English one when there's none for it. */
export const inLanguage = <T>(lines: { en: T } & Record<string, T>, language: string): T =>
    Object.hasOwn(lines, language) ? lines[language] : lines.en;
